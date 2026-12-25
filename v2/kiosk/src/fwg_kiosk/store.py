"""SQLite (WAL): roster, supervisors, punch/attempt outbox, meta. No images and no PINs, ever.

secure_delete is on, and every roster or supervisor change ends with a TRUNCATE checkpoint, so a purged
face template or a replaced PIN verifier is overwritten in the database file and gone from the WAL.
A database from before kiosks held only PIN verifiers is VACUUMed once, so free pages written before
secure_delete (old PIN hashes, old templates) are scrubbed too.
"""

from __future__ import annotations

import base64
import json
import random
import sqlite3
import threading
import time
import logging
import uuid
from collections import Counter
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

from .config import constants

log = logging.getLogger("fwg_kiosk.store")

SCHEMA = """
CREATE TABLE IF NOT EXISTS roster(worker_id TEXT PRIMARY KEY, name TEXT NOT NULL, employee_id TEXT,
  department TEXT NOT NULL, active INTEGER NOT NULL, sequence INTEGER NOT NULL, model_version TEXT,
  embedding BLOB);
CREATE TABLE IF NOT EXISTS supervisors(member_id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL,
  salt TEXT NOT NULL, iterations INTEGER NOT NULL, bits INTEGER NOT NULL, verifier INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS outbox_punches(key TEXT PRIMARY KEY, worker_id TEXT NOT NULL,
  occurred_at INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL,
  code TEXT, created_at INTEGER NOT NULL, synced_at INTEGER, retries INTEGER NOT NULL DEFAULT 0, retry_at INTEGER);
CREATE INDEX IF NOT EXISTS punches_by_worker ON outbox_punches(worker_id, occurred_at);
CREATE TABLE IF NOT EXISTS outbox_attempts(key TEXT PRIMARY KEY, payload TEXT NOT NULL, status TEXT NOT NULL,
  code TEXT, created_at INTEGER NOT NULL, synced_at INTEGER);
-- counts() runs for every camera frame: without these it reads a month of history each time.
CREATE INDEX IF NOT EXISTS punches_by_status ON outbox_punches(status);
CREATE INDEX IF NOT EXISTS attempts_by_status ON outbox_attempts(status);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""
OUTBOXES = ("outbox_punches", "outbox_attempts")


def wall_ms() -> int:
    return time.time_ns() // 1_000_000


@dataclass(frozen=True)
class Outcome:
    status: str  # created | debounced | discarded
    type: str | None = None
    occurred_at: int | None = None  # the new punch, or the earlier one that debounced it
    name: str = ""
    key: str | None = None


class Store:
    def __init__(self, path: str | Path, clock_ms=wall_ms):
        self.clock_ms = clock_ms
        self.db = sqlite3.connect(str(path), isolation_level=None, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.lock = threading.RLock()
        self.db.execute("PRAGMA secure_delete=ON")  # deleted rows are zeroed, not left in free space
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")  # a punch survives power loss once shown
        legacy = "hash" in {r["name"] for r in self.db.execute("PRAGMA table_info(supervisors)")}
        if legacy:
            # Before kiosks got lossy verifiers they held full PIN hashes: drop them for good and refetch.
            with self.tx() as db:
                db.execute("DROP TABLE supervisors")
                db.execute("DELETE FROM meta WHERE key='supervisors_digest'")
        self.db.executescript(SCHEMA)
        columns = {r["name"] for r in self.db.execute("PRAGMA table_info(outbox_punches)")}
        if "retry_at" not in columns:  # CONTRACT 6.4 "retry" rows wait here until they are due
            with self.tx() as db:
                db.execute("ALTER TABLE outbox_punches ADD COLUMN retries INTEGER NOT NULL DEFAULT 0")
                db.execute("ALTER TABLE outbox_punches ADD COLUMN retry_at INTEGER")
        if legacy:
            # Free pages from before secure_delete still hold old hashes and templates: rewrite the file once.
            with self.lock:
                self.db.execute("VACUUM")
        self.scrub()

    @contextmanager
    def tx(self):
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                yield self.db
            except BaseException:
                self.db.execute("ROLLBACK")
                raise
            self.db.execute("COMMIT")

    def scrub(self) -> None:
        """Copy the WAL into the (secure_delete) database file and truncate it to zero bytes."""
        with self.lock:
            busy, _, _ = self.db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
        if busy:
            log.warning("WAL checkpoint was blocked; deleted data stays in the WAL until the next one")

    def q(self, sql: str, *args) -> list[sqlite3.Row]:
        with self.lock:
            return self.db.execute(sql, args).fetchall()

    # ------------------------------------------------------------------ meta
    def meta(self, key: str, default=None):
        rows = self.q("SELECT value FROM meta WHERE key=?", key)
        return json.loads(rows[0]["value"]) if rows else default

    def set_meta(self, key: str, value) -> None:
        with self.lock:
            self.db.execute("INSERT OR REPLACE INTO meta VALUES (?, ?)", (key, json.dumps(value)))

    # ------------------------------------------------------------------ roster
    def apply_roster(self, mode: str, workers: list[dict], receipt_sequence: int | None = None) -> None:
        """Validate and commit one complete receipt, including its replay watermark."""
        if mode not in ("full", "delta"):
            raise ValueError("invalid roster mode")
        with self.tx() as db:
            previous = {r["worker_id"]: r for r in db.execute("SELECT * FROM roster")}
            high = self.meta("roster_sequence", max((r["sequence"] for r in previous.values()), default=0))
            if receipt_sequence is None and mode == "full":
                receipt_sequence = max((w["sequence"] for w in workers), default=0)
            if receipt_sequence is not None and (type(receipt_sequence) is not int or receipt_sequence < high):
                raise ValueError("stale roster receipt")
            # Remember sparse, disputed labels until this worker gets an explicit correction.
            # The raw value remains intact. Never guess which namesake owns a label.
            hidden = set(self.meta("roster_hidden", []))
            sparse = set(self.meta("roster_sparse", []))
            old_counts = Counter(r["employee_id"].upper() for r in previous.values() if r["employee_id"])
            if self.meta("roster_sparse") is None:  # upgrade an existing cache conservatively
                hidden.update(i for i, r in previous.items() if r["employee_id"] and old_counts[r["employee_id"].upper()] > 1)
            seen = set()
            if mode == "full":
                db.execute("DELETE FROM roster")
            for w in workers:
                wid, seq = w["id"], w["sequence"]
                if (not isinstance(wid, str) or not wid.strip() or wid in seen or type(w["active"]) is not bool
                        or type(seq) is not int or seq < 1 or (receipt_sequence is not None and seq > receipt_sequence)):
                    raise ValueError("invalid roster identity, status or revision")
                seen.add(wid)
                prior = previous.get(wid)
                employee = w.get("employeeId", prior["employee_id"] if prior else None)
                department = w.get("department", prior["department"] if prior else None)
                if any(x is not None and not isinstance(x, str) for x in (employee, department)):
                    raise ValueError("invalid roster metadata")
                t = w.get("template") if w["active"] else None
                row = (wid, w["name"], (employee or "").strip() or None, (department or "").strip(),
                       int(w["active"]), seq, t and t["modelVersion"], t and base64.b64decode(t["embedding"], validate=True))
                if prior and (seq < prior["sequence"] or (seq == prior["sequence"] and row != tuple(prior))):
                    raise ValueError("stale or conflicting worker revision")
                if mode == "delta" and seq <= high and (not prior or seq != prior["sequence"]):
                    raise ValueError("out-of-order roster delta")
                if "employeeId" in w:
                    hidden.discard(wid)
                    sparse.discard(wid)
                elif employee:
                    sparse.add(wid)
                db.execute("INSERT OR REPLACE INTO roster VALUES (?,?,?,?,?,?,?,?)", row)
            if mode == "full":
                if receipt_sequence == high and seen != previous.keys():
                    raise ValueError("conflicting full roster at the same revision")
                hidden.intersection_update(seen)
                sparse.intersection_update(seen)
            labels = {i: e.upper() for i, e in db.execute("SELECT worker_id, employee_id FROM roster WHERE employee_id IS NOT NULL")}
            counts = Counter(labels.values())
            hidden.update(i for i, label in labels.items() if counts[label] > 1 and (i in sparse or i not in seen))
            newest = max((w["sequence"] for w in workers), default=0)
            self.set_meta("roster_hidden", sorted(hidden))
            self.set_meta("roster_sparse", sorted(sparse))
            self.set_meta("roster_sequence", max(high, newest, receipt_sequence or 0))
            self.set_meta("roster_applied", True)
        self.scrub()  # a purged or replaced template must not survive in the WAL (R-BIO-04)

    def templates(self, model_version: str) -> dict[str, bytes]:
        rows = self.q("SELECT worker_id, embedding FROM roster WHERE active=1 AND embedding IS NOT NULL"
                      " AND model_version=?", model_version)
        return {r["worker_id"]: bytes(r["embedding"]) for r in rows}

    def workers(self) -> list[dict]:
        with self.lock:
            hidden = set(self.meta("roster_hidden", []))
            rows = [dict(r) for r in self.q(
                "SELECT worker_id, name, employee_id, department, active, sequence, embedding IS NOT NULL AS enrolled"
                " FROM roster ORDER BY name, worker_id")]
        # A sparse sender may report a new holder without explicitly clearing the
        # old one. Hide ambiguous labels until corrected. Still apply deactivations.
        counts = Counter(r["employee_id"].upper() for r in rows if r["employee_id"])
        for row in rows:
            if row["worker_id"] in hidden or (row["employee_id"] and counts[row["employee_id"].upper()] > 1):
                row["employee_id"] = None
        return rows

    # ------------------------------------------------------------------ supervisors
    def replace_supervisors(self, supervisors: list[dict], digest: str, sealing_key: dict | None = None) -> None:
        """Verifiers only (CONTRACT 6.3): an entry without one (an older server) is skipped, never stored."""
        with self.tx() as db:
            db.execute("DELETE FROM supervisors")
            for s in supervisors:
                p = s.get("pin") or {}
                if p.get("algorithm") != constants()["pin"]["verifierAlgorithm"] or "verifier" not in p:
                    continue
                db.execute("INSERT INTO supervisors VALUES (?,?,?,?,?,?,?)",
                           (s["memberId"], s["name"], s["role"], p["salt"], p["iterations"], p["bits"], p["verifier"]))
            db.execute("INSERT OR REPLACE INTO meta VALUES ('supervisors_digest', ?)", (json.dumps(digest),))
            db.execute("INSERT OR REPLACE INTO meta VALUES ('sealing_key', ?)", (json.dumps(sealing_key),))
        self.scrub()

    def supervisors(self) -> list[dict]:
        return [dict(r) for r in self.q("SELECT * FROM supervisors")]

    def sealing_key(self) -> dict | None:
        """The server's public key for sealing manual-punch PINs; None means manual punches are off."""
        return self.meta("sealing_key")

    # ------------------------------------------------------------------ punches
    def _direction(self, db, worker_id: str, direction: str, at: int) -> str:
        """R-PUNCH-05, evaluated inside the write transaction."""
        if direction in ("in", "out"):
            return direction
        last = db.execute("SELECT type, occurred_at FROM outbox_punches WHERE worker_id=?"
                          " AND status != 'quarantined' ORDER BY rowid DESC LIMIT 1", (worker_id,)).fetchone()
        stale_ms = constants()["recognition"]["autoDirectionStaleHours"] * 3_600_000
        # A negative age (clock restored backwards after a power cut) keeps toggling, as v1 did.
        if last and last["type"] == "in" and at - last["occurred_at"] <= stale_ms:
            return "out"
        return "in"

    def _insert_punch(self, db, payload: dict) -> None:
        db.execute("INSERT INTO outbox_punches(key, worker_id, occurred_at, type, payload, status, code, created_at,"
                   " synced_at) VALUES (?,?,?,?,?, 'pending', NULL, ?, NULL)",
                   (payload["key"], payload["workerId"], payload["occurredAt"], payload["type"],
                    json.dumps(payload), self.clock_ms()))

    def _insert_attempt(self, db, payload: dict) -> None:
        db.execute("INSERT INTO outbox_attempts VALUES (?, ?, 'pending', NULL, ?, NULL)",
                   (payload["key"], json.dumps(payload), self.clock_ms()))

    def record_face_punch(self, *, worker_id: str, template: bytes, direction: str, occurred_at: int,
                          punch: dict, attempt: dict) -> Outcome:
        """Write-time re-check, debounce (R-PUNCH-06) and direction in one BEGIN IMMEDIATE.

        `punch` holds score/margin/liveness/clockSynced/modelVersion; `attempt` the attempt fields.
        """
        debounce_ms = constants()["recognition"]["debounceMinutes"] * 60_000
        with self.tx() as db:
            w = db.execute("SELECT name, active, embedding FROM roster WHERE worker_id=?", (worker_id,)).fetchone()
            if not w or not w["active"] or w["embedding"] is None or bytes(w["embedding"]) != template:
                return Outcome("discarded")
            # Search the debounce window itself: a far-future punch must not
            # hide recent punches after a backward clock correction. Exclusive
            # bounds retain the existing absolute-age and exact-boundary rules.
            last = db.execute("SELECT occurred_at FROM outbox_punches WHERE worker_id=?"
                              " AND occurred_at > ? AND occurred_at < ?"
                              " AND status != 'quarantined' ORDER BY occurred_at DESC LIMIT 1",
                              (worker_id, occurred_at - debounce_ms, occurred_at + debounce_ms)).fetchone()
            if last:
                return Outcome("debounced", None, last["occurred_at"], w["name"])  # no write at all
            row = {"key": str(uuid.uuid4()), "workerId": worker_id,
                   "type": self._direction(db, worker_id, direction, occurred_at),
                   "occurredAt": occurred_at, "source": "face", "supervisorId": None, **punch}
            self._insert_punch(db, row)
            self._insert_attempt(db, {"key": str(uuid.uuid4()), **attempt, "punchKey": row["key"]})
            return Outcome("created", row["type"], occurred_at, w["name"], row["key"])

    def record_manual_punch(self, *, worker_id: str, supervisor_id: str, direction: str, type: str | None,
                            occurred_at: int, clock_synced: bool, seal: Callable[[dict], dict]) -> Outcome:
        """R-PUNCH-04: source manual, names the supervisor, no score. Deactivated workers allowed.

        `seal(row)` returns the row's `pinSeal` (the PIN sealed to the server for exactly this row);
        only that ciphertext is stored. If it raises, nothing is written.
        """
        with self.tx() as db:
            w = db.execute("SELECT name FROM roster WHERE worker_id=?", (worker_id,)).fetchone()
            if not w:
                return Outcome("discarded")
            row = {"key": str(uuid.uuid4()), "workerId": worker_id,
                   "type": type or self._direction(db, worker_id, direction, occurred_at),
                   "occurredAt": occurred_at, "source": "manual", "score": None, "margin": None,
                   "liveness": "not_checked", "clockSynced": clock_synced, "modelVersion": None,
                   "supervisorId": supervisor_id}
            row["pinSeal"] = seal(row)
            self._insert_punch(db, row)
            return Outcome("created", row["type"], occurred_at, w["name"], row["key"])

    def add_attempt(self, attempt: dict) -> None:
        with self.tx() as db:
            self._insert_attempt(db, {"key": str(uuid.uuid4()), "punchKey": None, **attempt})

    # ------------------------------------------------------------------ outbox
    _DUE = "status='pending' AND (retry_at IS NULL OR retry_at <= ?)"

    def pending(self, table: str, limit: int, *, wait_for_punches: bool = False) -> list[dict]:
        """Rows to upload now, oldest first. A punch the server asked to retry waits until its retry_at."""
        assert table in OUTBOXES
        now = self.clock_ms()
        # Use the same SQLite snapshot for the queue check and the attempt batch.
        ready = f" AND NOT EXISTS (SELECT 1 FROM outbox_punches WHERE {self._DUE})" if wait_for_punches else ""
        due = self._DUE if table == "outbox_punches" else "status='pending'"
        args = (now,) * (due.count("?") + ready.count("?"))
        rows = self.q(f"SELECT payload FROM {table} WHERE {due}{ready} ORDER BY created_at, rowid LIMIT ?", *args, limit)
        return [json.loads(r["payload"]) for r in rows]

    def due_punches(self) -> int:
        return self.q(f"SELECT count(*) AS n FROM outbox_punches WHERE {self._DUE}", self.clock_ms())[0]["n"]

    def retry_delay_ms(self, retries: int, retry_after_ms) -> int:
        """kioskProtocol.retryBaseSeconds doubling to retryMaxSeconds (+0-20% jitter), never before the server's retryAfterMs."""
        K = constants()["kioskProtocol"]
        base = min(K["retryBaseSeconds"] * 2 ** min(retries, 20), K["retryMaxSeconds"]) * 1000
        after = retry_after_ms if isinstance(retry_after_ms, (int, float)) and retry_after_ms > 0 else 0
        return int(max(after, base * (1 + 0.2 * random.random())))

    def apply_results(self, table: str, results: list[dict]) -> None:
        """created/duplicate -> synced; rejected -> quarantined (never retried); retry (punches) -> stays pending
        until retry_at, with backoff, and its code kept for the local admin line. Absent keys stay pending."""
        assert table in OUTBOXES
        now = self.clock_ms()
        with self.tx() as db:
            for r in results:
                if r.get("status") in ("created", "duplicate"):
                    db.execute(f"UPDATE {table} SET status='synced', synced_at=? WHERE key=? AND status='pending'",
                               (now, r["key"]))
                elif r.get("status") == "rejected":
                    db.execute(f"UPDATE {table} SET status='quarantined', code=?, synced_at=? WHERE key=?"
                               " AND status='pending'", (r.get("code") or "REJECTED", now, r["key"]))
                elif r.get("status") == "retry" and table == "outbox_punches":
                    row = db.execute("SELECT retries FROM outbox_punches WHERE key=? AND status='pending'",
                                     (r["key"],)).fetchone()
                    if row:
                        db.execute("UPDATE outbox_punches SET retries=retries+1, retry_at=?, code=? WHERE key=?",
                                   (now + self.retry_delay_ms(row["retries"], r.get("retryAfterMs")),
                                    str(r.get("code") or "RETRY")[:64], r["key"]))

    def counts(self) -> dict[str, int]:
        def n(table, status):
            return self.q(f"SELECT count(*) AS n FROM {table} WHERE status=?", status)[0]["n"]
        return {"queuedPunches": n("outbox_punches", "pending"), "queuedAttempts": n("outbox_attempts", "pending"),
                "quarantinedPunches": n("outbox_punches", "quarantined")}

    def waiting_groups(self) -> list[dict]:
        """Punches the server asked to send again (CONTRACT 6.4 "retry"), by code: queued, not refused."""
        rows = self.q("SELECT code, count(*) AS n FROM outbox_punches WHERE status='pending' AND code IS NOT NULL"
                      " GROUP BY code ORDER BY n DESC")
        return [{"code": r["code"], "count": r["n"]} for r in rows]

    def rejected_groups(self, limit: int | None = None) -> list[dict]:
        """Refused punches still kept here, by (code, source), newest first: the heartbeat's `rejectedPunches`."""
        limit = limit or constants()["kioskProtocol"]["healthRejectedGroups"]
        rows = self.q("SELECT code, json_extract(payload, '$.source') AS source, count(*) AS n, max(synced_at) AS last"
                      " FROM outbox_punches WHERE status='quarantined' GROUP BY code, source"
                      " ORDER BY last DESC, n DESC LIMIT ?", limit)
        return [{"code": (r["code"] or "REJECTED")[:64], "source": r["source"] if r["source"] == "manual" else "face",
                 "count": r["n"], "lastAt": r["last"]} for r in rows]

    def recent_punches(self, limit: int = 6) -> list[dict]:
        return [dict(r) for r in self.q(
            "SELECT p.type, p.occurred_at, p.status, coalesce(r.name, '') AS name FROM outbox_punches p"
            " LEFT JOIN roster r ON r.worker_id = p.worker_id ORDER BY p.occurred_at DESC LIMIT ?", limit)]

    def prune(self) -> None:
        """Synced rows go after 30 days, quarantined after 90 (kioskProtocol retention)."""
        K, now = constants()["kioskProtocol"], self.clock_ms()
        with self.tx() as db:
            for table in OUTBOXES:
                db.execute(f"DELETE FROM {table} WHERE status='synced' AND synced_at < ?",
                           (now - K["localHistoryRetentionDays"] * 86_400_000,))
                db.execute(f"DELETE FROM {table} WHERE status='quarantined' AND synced_at < ?",
                           (now - K["quarantineRetentionDays"] * 86_400_000,))
