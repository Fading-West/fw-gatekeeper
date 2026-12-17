"""Synthetic contract model. No transport, credentials or deployed backend."""
from __future__ import annotations

import base64
from contextlib import closing
from dataclasses import asdict, dataclass
from hashlib import sha256
import json
import math
from pathlib import Path
import sqlite3
import time

import numpy as np

from fwg_kiosk.config import constants


class Stop(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Stop(reason)


# The source PNG hashes are from the private *synthetic* fixture manifest.
# The DB identity and vector below are deliberately test-only. No real template
# pin or authenticated staging grant is available to this prototype.
NEGATIVE_PNG = "561ccdc0a2b0602ed810f6a52bc15a25348d59f02b9f59f67f8917824656af22"
ENROLLED_PNG = "6c008d3ad0725a65f643113164349dd1dc560b39037ed509de7162c0b10ec634"
NOISE = "bddea44a2be73e004a0dde2a7a3ab8f138b5393850333b37ef562dce2aea862f"
TEMPLATE = "c71873f6f3105b15ca6cd4b1db85011b4339558a0e0d912527da8a7011988b40"
SPEC_SHA = "d29741ec5b67d3797edd2a572a911dbcb055d81756d7eaad0dfc2f693bfa9826"
MODEL = "fwg2-buffalo_s@0ff17518-scrfd640-arcface112-mbf512"
EMPTY = sha256(b"[]").hexdigest()
STEPS = ("open", "snapshot", "confirm_cache", "rejection", "finish")


@dataclass(frozen=True)
class Binding:
    origin: str = "memory://fake-bench"
    device: str = "synthetic-kiosk-3"
    registration: str = "synthetic-registration-3"
    principal: str = "synthetic-bench-only"
    grant: str = "synthetic-grant-1"
    generation: int = 1
    scope: str = "exclusive-private-receipts-v1"
    worker: str = "synthetic-reference-1"
    employee: str = "SIM-FACE-17"
    sequence: int = 53
    model: str = MODEL
    negative_png: str = NEGATIVE_PNG
    enrolled_png: str = ENROLLED_PNG
    probe: str = NOISE
    template: str = TEMPLATE


APPROVED = Binding()


def unit_vector(v):
    require(isinstance(v, np.ndarray) and v.shape == (512,) and v.dtype.kind == "f"
            and np.isfinite(v).all() and abs(float(np.linalg.norm(v.astype(np.float64))) - 1) < 0.001,
            "invalid embedding")
    return v


def validate_fixture(rows):
    require(len(rows) == 52 and len({w["id"] for w in rows}) == 52
            and all(type(w["active"]) is bool for w in rows)
            and sum(w["active"] for w in rows) == 50, "roster size")
    # Compare the whole synthetic manifest, including identity, active status,
    # row sequence, null fields and canonical template representation.
    require(encoded(rows) == encoded(synthetic_roster()), "roster differs from approved fixture")
    ref = rows[-1]
    raw = base64.b64decode(ref["template"]["embedding"], validate=True)
    require(ref["id"] == APPROVED.worker and ref["employeeId"] == APPROVED.employee
            and ref["template"]["modelVersion"] == APPROVED.model
            and ref["sequence"] == APPROVED.sequence and sha256(raw).hexdigest() == TEMPLATE,
            "unapproved template")
    unit_vector(np.frombuffer(raw, dtype="<f4"))


def synthetic_roster():
    rows = [{"id": f"fake-{i}", "name": "Fictional", "employeeId": f"SIM-{1000+i}",
             "active": i <= 48, "department": "Simulation", "sequence": i, "template": None}
            for i in range(1, 51)]
    rows.append({**rows[0], "id": "fake-extra", "employeeId": None, "sequence": 51})
    vec = np.zeros(512, dtype="<f4")
    vec[0] = 1
    rows.append({**rows[0], "id": APPROVED.worker, "employeeId": APPROVED.employee,
                 "sequence": 53, "template": {"modelVersion": MODEL,
                                             "embedding": base64.b64encode(vec).decode()}})
    return rows


def check_rejection(row):
    rules = constants()["recognition"]
    require(set(row) == {"candidateWorkerId", "decision", "bestScore", "secondScore", "margin",
                         "threshold", "minMargin", "modelVersion", "liveness", "punchKey", "key",
                         "occurredAt"} and row["decision"] == "rejected_unknown"
            and row["punchKey"] is None and row["candidateWorkerId"] == APPROVED.worker
            and row["modelVersion"] == MODEL and row["liveness"] == "not_checked"
            and row["secondScore"] is None and row["margin"] is None
            and row["threshold"] == rules["matchThreshold"] and row["minMargin"] == rules["minMargin"]
            and type(row["bestScore"]) is float and math.isfinite(row["bestScore"])
            and -1.00001 <= row["bestScore"] < rules["matchThreshold"] - rules["nearMissMargin"]
            and isinstance(row["key"], str) and row["key"], "invalid attempt")


def encoded(value):
    return json.dumps(value, sort_keys=True, allow_nan=False, separators=(",", ":"))


class FakeBackend:
    """Test-only transactional model of a separate bench namespace.

    Provisioning is a test fixture operation, never part of run(). The shared
    registration is a sentinel. No step writes it, even on success.
    """
    def __init__(self, path: Path, *, clock=time.monotonic):
        self.path = path
        self.clock = clock
        self.identity = APPROVED  # simulated authenticated context, independent of caller
        self.rows = synthetic_roster()

    def db(self, mode):
        return sqlite3.connect(self.path.as_uri() + "?mode=" + mode, uri=True, timeout=0)

    def provision(self):
        with closing(self.db("rwc")) as db, db:
            db.executescript("""
                CREATE TABLE ordinary(pending TEXT, applied INTEGER, purge INTEGER, last_seen INTEGER);
                INSERT INTO ordinary VALUES (NULL, 7, 12, 0);
                CREATE TABLE authority(binding TEXT, valid_until REAL, exclusive INTEGER,
                                       supervisors TEXT, active INTEGER);
                CREATE TABLE private_run(grant_id TEXT PRIMARY KEY, owner TEXT UNIQUE,
                    deadline REAL, next_step INTEGER, receipt TEXT, acknowledged INTEGER,
                    attempt_key TEXT UNIQUE, finished INTEGER);
            """)
            db.execute("INSERT INTO authority VALUES (?,?,1,?,1)",
                       (encoded(asdict(APPROVED)), self.clock() + 300, EMPTY))

    def _verify(self, db):
        authority, = db.execute("SELECT * FROM authority").fetchall()
        binding, expiry, exclusive, supervisors, active = authority
        spec = (Path(__file__).resolve().parents[2] / "spec/constants.json").read_bytes()
        require(sha256(spec).hexdigest() == SPEC_SHA and encoded(constants()) == encoded(json.loads(spec))
                and constants()["face"]["modelVersion"] == MODEL
                and type(self.identity) is Binding and encoded(asdict(self.identity)) == binding
                and binding == encoded(asdict(APPROVED))
                and self.clock() < expiry and exclusive == active == 1 and supervisors == EMPTY,
                "unproven identity, grant or isolation")
        (pending,), = db.execute("SELECT pending FROM ordinary").fetchall()
        require(pending is None, "ordinary receipt outstanding")
        validate_fixture(self.rows)

    def inspect(self):
        with closing(self.db("ro")) as db:
            db.execute("BEGIN")
            self._verify(db)
            require(db.execute("SELECT 1 FROM private_run").fetchone() is None, "grant spent")
            return self.identity

    def exchange(self, owner, index, operation, body):
        # Recheck under the same lock as the write. A prior read is not a lease.
        with closing(self.db("rw")) as db, db:
            db.execute("BEGIN IMMEDIATE")
            self._verify(db)
            require(type(index) is int and 0 <= index < len(STEPS) and operation == STEPS[index], "route denied")
            grant = APPROVED.grant
            current = db.execute("SELECT * FROM private_run WHERE grant_id=?", (grant,)).fetchone()
            if index == 0:
                require(current is None and owner, "grant spent")
                db.execute("INSERT INTO private_run VALUES (?,?,?,0,NULL,0,NULL,0)",
                           (grant, owner, self.clock() + 60))
            else:
                require(current and current[1] == owner and current[2] > self.clock()
                        and current[3] == index and not current[7], "stale or foreign cache")
            response = {}
            if operation in ("open", "finish"):
                require(encoded(body) == encoded({"ntp": True, "v1": True}), "health denied")
                if operation == "finish":
                    require(current[5] and current[6], "incomplete bench")
                    db.execute("UPDATE private_run SET finished=1 WHERE grant_id=?", (grant,))
            elif operation == "snapshot":
                require(encoded(body) == encoded({"full": True}) and current[4] is None, "receipt conflict")
                receipt = sha256(encoded([grant, owner, APPROVED.sequence]).encode()).hexdigest()
                db.execute("UPDATE private_run SET receipt=? WHERE grant_id=?", (receipt, grant))
                response = {"receipt": receipt, "rows": self.rows, "sequence": APPROVED.sequence,
                            "full": True, "done": True}
            elif operation == "confirm_cache":
                require(current[4] and encoded(body) == encoded(
                    {"receipt": current[4], "sequence": APPROVED.sequence}),
                        "foreign receipt")
                db.execute("UPDATE private_run SET acknowledged=1 WHERE grant_id=?", (grant,))
                response = dict(body)
            elif operation == "rejection":
                require(current[5] and current[6] is None, "attempt disallowed")
                check_rejection(body)
                db.execute("UPDATE private_run SET attempt_key=? WHERE grant_id=?", (body["key"], grant))
                response = {"key": body["key"], "status": "created"}
            db.execute("UPDATE private_run SET next_step=? WHERE grant_id=?", (index + 1, grant))
            return 200, {"step": operation, "owner": owner, "grant": grant, "result": response}


def reconcile(journal, ledger, attempts):
    """Classify quiescent synthetic evidence. Never resumes, resends or clears anything.

    Callers supply the journal, private_run rows, and local (key, status) rows.
    Even a consistent result requires separate cache and ordinary-state checks.
    """
    require(journal and len(ledger) <= 1 and len(attempts) <= 1, "ambiguous evidence")
    owner = journal[0]["owner"]
    require(isinstance(owner, str) and len(owner) == 32, "missing owner")
    expected = [("claimed", 0)]
    for i in range(len(STEPS)):
        expected.extend([("intent", i), ("confirmed", i)])
    expected.append(("complete", len(STEPS)))
    require(journal == [dict(phase=p, step=i, owner=owner) for p, i in expected[:len(journal)]],
            "broken journal")
    confirmed = sum(row["phase"] == "confirmed" for row in journal)
    outstanding = journal[-1]["phase"] == "intent"
    if not ledger:
        require(confirmed == 0 and not attempts, "missing grant evidence")
        return "hold-unclaimed"
    [(grant, cache, _, step, receipt, ack, key, finished)] = ledger
    require(grant == APPROVED.grant and cache == owner
            and 1 <= step <= len(STEPS) and confirmed <= step <= confirmed + int(outstanding),
            "divergent grant")
    expected_receipt = sha256(encoded([grant, owner, APPROVED.sequence]).encode()).hexdigest()
    require(receipt == (expected_receipt if step >= 2 else None)
            and ack == int(step >= 3) and finished == int(step == 5), "divergent receipt")
    if step >= 4:
        require(key and attempts in ([(key, "pending")], [(key, "synced")]), "divergent attempt")
        if attempts == [(key, "pending")]:
            require(step == 4, "finished with pending attempt")
            return "hold-committed-attempt"
    else:
        require(key is None and (not attempts or step == 3 and attempts[0][1] == "pending"),
                "unexpected attempt")
    if journal[-1]["phase"] == "complete":
        return "complete"
    return "hold-lost-reply" if step > confirmed else "hold-incomplete"
