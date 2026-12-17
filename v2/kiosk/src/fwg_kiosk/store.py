"""SQLite (WAL): roster, supervisors, punch/attempt outbox, meta. No images, ever."""

from __future__ import annotations

import base64
import json
import sqlite3
import threading
import time
import uuid
from collections import Counter
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

from .config import constants

SCHEMA = """
CREATE TABLE IF NOT EXISTS roster(worker_id TEXT PRIMARY KEY, name TEXT NOT NULL, employee_id TEXT,
  department TEXT NOT NULL, active INTEGER NOT NULL, sequence INTEGER NOT NULL, model_version TEXT,
  embedding BLOB);
CREATE TABLE IF NOT EXISTS supervisors(member_id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL,
  salt TEXT NOT NULL, hash TEXT NOT NULL, iterations INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS outbox_punches(key TEXT PRIMARY KEY, worker_id TEXT NOT NULL,
  occurred_at INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL,
  code TEXT, created_at INTEGER NOT NULL, synced_at INTEGER);
CREATE INDEX IF NOT EXISTS punches_by_worker ON outbox_punches(worker_id, occurred_at);
CREATE TABLE IF NOT EXISTS outbox_attempts(key TEXT PRIMARY KEY, payload TEXT NOT NULL, status TEXT NOT NULL,
  code TEXT, created_at INTEGER NOT NULL, synced_at INTEGER);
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
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")  # a punch survives power loss once shown
        self.db.executescript(SCHEMA)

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
    def replace_supervisors(self, supervisors: list[dict], digest: str) -> None:
        with self.tx() as db:
            db.execute("DELETE FROM supervisors")
            for s in supervisors:
                p = s["pin"]
                db.execute("INSERT INTO supervisors VALUES (?,?,?,?,?,?)",
                           (s["memberId"], s["name"], s["role"], p["salt"], p["hash"], p["iterations"]))
            db.execute("INSERT OR REPLACE INTO meta VALUES ('supervisors_digest', ?)", (json.dumps(digest),))

    def supervisors(self) -> list[dict]:
        return [dict(r) for r in self.q("SELECT * FROM supervisors")]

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
        db.execute("INSERT INTO outbox_punches VALUES (?,?,?,?,?, 'pending', NULL, ?, NULL)",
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
            last = db.execute("SELECT occurred_at FROM outbox_punches WHERE worker_id=?"
                              " AND status != 'quarantined' ORDER BY occurred_at DESC LIMIT 1",
                              (worker_id,)).fetchone()
            if last and abs(occurred_at - last["occurred_at"]) < debounce_ms:
                return Outcome("debounced", None, last["occurred_at"], w["name"])  # no write at all
            row = {"key": str(uuid.uuid4()), "workerId": worker_id,
                   "type": self._direction(db, worker_id, direction, occurred_at),
                   "occurredAt": occurred_at, "source": "face", "supervisorId": None, **punch}
            self._insert_punch(db, row)
            self._insert_attempt(db, {"key": str(uuid.uuid4()), **attempt, "punchKey": row["key"]})
            return Outcome("created", row["type"], occurred_at, w["name"], row["key"])

    def record_manual_punch(self, *, worker_id: str, supervisor_id: str, direction: str, type: str | None,
                            occurred_at: int, clock_synced: bool) -> Outcome:
        """R-PUNCH-04: source manual, names the supervisor, no score. Deactivated workers allowed."""
        with self.tx() as db:
            w = db.execute("SELECT name FROM roster WHERE worker_id=?", (worker_id,)).fetchone()
            if not w:
                return Outcome("discarded")
            row = {"key": str(uuid.uuid4()), "workerId": worker_id,
                   "type": type or self._direction(db, worker_id, direction, occurred_at),
                   "occurredAt": occurred_at, "source": "manual", "score": None, "margin": None,
                   "liveness": "not_checked", "clockSynced": clock_synced, "modelVersion": None,
                   "supervisorId": supervisor_id}
            self._insert_punch(db, row)
            return Outcome("created", row["type"], occurred_at, w["name"], row["key"])

    def add_attempt(self, attempt: dict) -> None:
        with self.tx() as db:
            self._insert_attempt(db, {"key": str(uuid.uuid4()), "punchKey": None, **attempt})

    # ------------------------------------------------------------------ outbox
    def pending(self, table: str, limit: int, *, wait_for_punches: bool = False) -> list[dict]:
        assert table in OUTBOXES
        # Use the same SQLite snapshot for the queue check and the attempt batch.
        ready = " AND NOT EXISTS (SELECT 1 FROM outbox_punches WHERE status='pending')" if wait_for_punches else ""
        rows = self.q(f"SELECT payload FROM {table} WHERE status='pending'{ready} ORDER BY created_at, rowid LIMIT ?", limit)
        return [json.loads(r["payload"]) for r in rows]

    def apply_results(self, table: str, results: list[dict]) -> None:
        """created/duplicate -> synced; rejected -> quarantined (never retried). Absent keys stay pending."""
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

    def counts(self) -> dict[str, int]:
        def n(table, status):
            return self.q(f"SELECT count(*) AS n FROM {table} WHERE status=?", status)[0]["n"]
        return {"queuedPunches": n("outbox_punches", "pending"), "queuedAttempts": n("outbox_attempts", "pending"),
                "quarantinedPunches": n("outbox_punches", "quarantined")}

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
