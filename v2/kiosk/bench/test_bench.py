"""Run via check_offline.py. No hosts, hardware, credentials or live records."""
from contextlib import closing
from dataclasses import replace
import json
import os
import runpy
import socket
import sqlite3
import sys

import numpy as np
import pytest

if not getattr(sys, "_bench_offline", False):
    pytest.skip("requires socket-denied check_offline.py", allow_module_level=True)

from fwg_kiosk import fake_face, state
from fwg_kiosk.store import Store
from isolation import APPROVED, STEPS, FakeBackend, Stop, reconcile
import one_encounter as bench


PROBE = bytes(range(256)) * 225
HEALTH = {"ntp": True, "v1": True}


def forbidden(*args, **kwargs):
    pytest.fail("unexpected access")


class Rig:
    def __init__(self, tmp):
        self.now = 1000.0
        self.root = tmp / "bench"
        self.root.mkdir(mode=0o700)
        self.cache = self.root / APPROVED.grant
        self.backend = FakeBackend(tmp / "prototype.db", clock=lambda: self.now)
        self.backend.provision()
        self.sample = bench.Sample(APPROVED.device, APPROVED.grant, self.now, 42, 0, True, True, True, True)
        self.synchronized = True
        self.calls = []
        self.original = self.backend.exchange
        self.backend.exchange = self.exchange
        self.before = self.after = None

    def exchange(self, owner, index, op, body):
        self.calls.append(op)
        if self.before:
            self.before(op)
        status, reply = self.original(owner, index, op, body)
        if self.after:
            return self.after(op, status, reply)
        return status, reply

    def guard(self):
        return bench.Interlock(lambda: self.sample, lambda: self.synchronized, lambda: self.now)

    def run(self):
        bench.run(self.backend, self.guard(), self.root, PROBE)

    def rows(self, sql):
        with closing(self.backend.db("ro")) as db:
            return db.execute(sql).fetchall()

    def change(self, sql, args=()):
        with closing(self.backend.db("rw")) as db, db:
            db.execute(sql, args)

    def local(self, sql):
        with closing(sqlite3.connect((self.cache / "kiosk.db").as_uri() + "?mode=ro", uri=True)) as db:
            return db.execute(sql).fetchall()

    def journal(self):
        return [json.loads(s) for s in (self.cache / "journal.jsonl").read_text().splitlines()]

    def outcome(self):
        return reconcile(self.journal(), self.rows("SELECT * FROM private_run"),
                         self.local("SELECT key,status FROM outbox_attempts"))

    def clean(self):
        assert not self.calls and not self.cache.exists()
        assert self.rows("SELECT * FROM private_run") == []


@pytest.fixture
def rig(tmp_path, monkeypatch):
    with pytest.raises(PermissionError, match="sockets denied"):
        socket.socket()
    import cv2
    monkeypatch.setattr(cv2, "VideoCapture", forbidden)
    monkeypatch.setattr(bench.Config, "credential", property(forbidden))
    for attr in ("run", "load_kit"):
        monkeypatch.setattr(bench.NegativeOnly, attr, forbidden)
    r = Rig(tmp_path)
    yield r
    assert r.calls == list(STEPS[:len(r.calls)])
    assert r.rows("SELECT applied,purge,last_seen FROM ordinary") == [(7, 12, 0)]
    assert len(r.rows("SELECT * FROM private_run")) <= 1
    if (r.cache / "kiosk.db").exists():
        assert not r.local("SELECT * FROM outbox_punches")
        assert not r.local("SELECT * FROM supervisors")


def test_cli_always_blocked(rig):
    with pytest.raises(SystemExit, match="STOP"):
        runpy.run_path(bench.__file__, run_name="__main__")
    rig.clean()


def test_legacy_backend_cannot_run(rig):
    with pytest.raises(Stop, match="local backend only"):
        bench.run(object(), rig.guard(), rig.root, PROBE)
    rig.clean()


def test_success(rig):
    rig.run()
    assert rig.calls == list(STEPS)
    assert rig.rows("SELECT pending FROM ordinary") == [(None,)]
    assert rig.rows("SELECT next_step,acknowledged,finished FROM private_run") == [(5, 1, 1)]
    assert rig.local("SELECT count(*),sum(active),count(embedding) FROM roster") == [(52,50,1)]
    [(key, payload, status)] = rig.local("SELECT key,payload,status FROM outbox_attempts")
    assert status == "synced" and json.loads(payload)["decision"] == "rejected_unknown"
    assert rig.rows("SELECT attempt_key FROM private_run") == [(key,)]
    assert rig.cache.stat().st_mode & 0o777 == 0o700
    assert rig.journal()[-1]["phase"] == "complete"
    assert rig.outcome() == "complete"


@pytest.mark.parametrize("field", list(APPROVED.__dataclass_fields__))
def test_wrong_binding_no_effects(rig, field):
    rig.backend.identity = replace(APPROVED, **{field: "foreign"})
    with pytest.raises(Stop):
        rig.run()
    rig.clean()


@pytest.mark.parametrize("sql", [
    "UPDATE authority SET exclusive=0", "UPDATE authority SET active=0",
    "UPDATE authority SET supervisors='present'", "UPDATE authority SET valid_until=1000",
    "UPDATE authority SET binding='stale'", "UPDATE ordinary SET pending='foreign'",
])
def test_unproven_isolation_no_effects(rig, sql):
    rig.change(sql)
    ordinary = rig.rows("SELECT * FROM ordinary")
    with pytest.raises(Stop):
        rig.run()
    rig.clean()
    assert rig.rows("SELECT * FROM ordinary") == ordinary


@pytest.mark.parametrize("op", STEPS)
@pytest.mark.parametrize("sql", ["UPDATE authority SET exclusive=0",
                                 "UPDATE ordinary SET pending='foreign'",
                                 "UPDATE authority SET binding='rotated'"])
def test_race_rechecked_inside_effect(rig, op, sql):
    def race(step):
        if step == op:
            rig.change(sql)
    rig.before = race
    with pytest.raises(Stop):
        rig.run()
    i = STEPS.index(op)
    assert rig.rows("SELECT next_step FROM private_run") == ([(i,)] if i else [])
    if "pending" in sql:
        assert rig.rows("SELECT pending FROM ordinary") == [("foreign",)]


@pytest.mark.parametrize("case", ["count", "employee", "duplicate", "worker", "active", "model",
                                  "sequence", "identity", "template", "extra", "missing", "supervisor"])
def test_roster_substitution_no_effects(rig, case):
    rows = rig.backend.rows
    ref = rows[-1]
    if case == "count":
        rows.pop()
    elif case == "employee":
        ref["employeeId"] = "foreign"
    elif case == "duplicate":
        rows[1]["employeeId"] = ref["employeeId"]
    elif case == "worker":
        ref["id"] = "different"
    elif case == "active":
        ref["active"] = False
    elif case == "model":
        ref["template"]["modelVersion"] = "wrong"
    elif case == "sequence":
        ref["sequence"] -= 1
    elif case == "identity":
        rows[2]["name"] = "replaced"
    elif case == "template":
        # Equally valid unit vector, but a different reference.
        import base64
        ref["template"]["embedding"] = base64.b64encode(bytes(511*4) + b"\x00\x00\x80?").decode()
    elif case == "extra":
        rows[0]["template"] = ref["template"]
    elif case == "missing":
        ref["template"] = None
    elif case == "supervisor":
        ref["supervisors"] = [{}]
    with pytest.raises(Stop):
        rig.run()
    rig.clean()


def test_wrong_probe_before_claim(rig):
    with pytest.raises(Stop, match="probe"):
        bench.run(rig.backend, rig.guard(), rig.root, PROBE[::-1])
    rig.clean()


@pytest.mark.parametrize("case", ["zero", "tiny", "large", "nan", "inf", "short", "rank", "int", "none"])
def test_bad_probe_vector_before_match(rig, case, monkeypatch):
    v = np.zeros(512, np.float32)
    v[0] = dict(zero=0, tiny=1e-25, large=2, nan=np.nan, inf=np.inf).get(case, 1)
    v = {"short":v[:-1], "rank":v[None,:], "int":v.astype(int) if case == "int" else None,
         "none":None}.get(case, v)
    monkeypatch.setattr(fake_face, "embedding_for", lambda frame: v)
    from fwg_face.matcher import FreshFaceMatcher
    monkeypatch.setattr(FreshFaceMatcher, "match", forbidden)
    with pytest.raises(Stop, match="invalid embedding"):
        rig.run()
    assert not rig.local("SELECT * FROM outbox_attempts")
    assert len(rig.calls) == 3


@pytest.mark.parametrize("score", [1.0, 0.42])
def test_positive_or_near_miss(rig, monkeypatch, score):
    vec = np.zeros(512, np.float32)
    vec[:2] = score, np.sqrt(1-score**2)
    monkeypatch.setattr(fake_face, "embedding_for", lambda frame: vec)
    with pytest.raises(Stop, match="recognition result"):
        rig.run()
    assert not rig.local("SELECT * FROM outbox_attempts")


def test_punch_effect_and_sql_denied(rig, tmp_path):
    with pytest.raises(Stop, match="forbidden"):
        bench.NegativeOnly._run(None, state.RecordPunch(None, "not_checked"))
    store = Store(tmp_path / "dummy.db")
    with closing(store.db):
        store.db.set_authorizer(bench.deny_punches)
        with pytest.raises(sqlite3.DatabaseError):
            store.db.execute("INSERT INTO outbox_punches DEFAULT VALUES")


@pytest.mark.parametrize("route", ["/roster", "/roster/ack", "/punches", "/enroll", "/supervisors", "finish"])
def test_forbidden_step_burns_budget(rig, route):
    api = bench.Budget(rig.backend, rig.guard(), rig.root)
    with pytest.raises(Stop):
        api.post(route, {})
    with pytest.raises(Stop, match="closed"):
        api.post("open", HEALTH)
    assert not rig.calls


@pytest.mark.parametrize("code", [301,302,303,307,308,401,409,429,500,503])
def test_no_redirect_or_retry(rig, code):
    rig.after = lambda *args: (code, {"location": "https://other.invalid"})
    with pytest.raises(Stop, match="status"):
        rig.run()
    assert rig.calls == ["open"]


@pytest.mark.parametrize("step", STEPS)
@pytest.mark.parametrize("error", [KeyboardInterrupt, TimeoutError])
def test_interruption_or_lost_ack_after_commit(rig, step, error):
    def lost(op, status, reply):
        if op == step:
            raise error
        return status, reply
    rig.after = lost
    with pytest.raises(error):
        rig.run()
    count = STEPS.index(step) + 1
    assert rig.rows("SELECT next_step FROM private_run") == [(count,)]
    assert rig.journal()[-1]["phase"] == "intent"
    assert rig.outcome() == ("hold-committed-attempt" if step == "rejection" else "hold-lost-reply")
    if step == "confirm_cache":
        assert rig.rows("SELECT acknowledged FROM private_run") == [(1,)]
        assert not rig.local("SELECT * FROM outbox_attempts")
    if step == "rejection":
        assert rig.rows("SELECT attempt_key IS NOT NULL FROM private_run") == [(1,)]
        assert rig.local("SELECT status FROM outbox_attempts") == [("pending",)]
    rig.after = None
    with pytest.raises(Stop, match="spent"):
        rig.run()
    assert len(rig.calls) == count


@pytest.mark.parametrize("step", STEPS)
def test_interruption_before_commit(rig, step):
    def interrupt(op):
        if op == step:
            raise KeyboardInterrupt
    rig.before = interrupt
    with pytest.raises(KeyboardInterrupt):
        rig.run()
    assert rig.journal()[-1]["phase"] == "intent"
    assert rig.outcome() == ("hold-unclaimed" if step == "open" else "hold-incomplete")
    with pytest.raises(Stop, match="spent|claimed"):
        rig.run()
    assert len(rig.calls) == STEPS.index(step)+1


@pytest.mark.parametrize("case", ["receipt", "owner", "grant", "supervisor", "partial", "forged_ack",
                                  "wrong_key", "duplicate", "empty"])
def test_malformed_responses(rig, case):
    def alter(op, status, msg):
        data = msg["result"]
        if op == "snapshot":
            if case in ("owner", "grant"):
                msg[case] = "foreign"
            elif case == "supervisor":
                data["supervisors"] = [{}]
            elif case == "partial":
                data["done"] = False
            elif case == "receipt":
                data["receipt"] = "foreign"
        if op == "confirm_cache" and case == "forged_ack":
            data["sequence"] = 54
        if op == "rejection":
            if case == "wrong_key":
                data["key"] = "foreign"
            elif case == "duplicate":
                data["status"] = "duplicate"
            elif case == "empty":
                data.clear()
        return status, msg
    rig.after = alter
    with pytest.raises(Stop):
        rig.run()
    assert len(rig.calls) == (4 if case in ("wrong_key", "duplicate", "empty")
                              else 3 if case == "forged_ack" else 2)


def test_local_exclusion_before_any_remote_effect(rig):
    bench.Budget(rig.backend, rig.guard(), rig.root)
    with pytest.raises(Stop, match="claimed"):
        rig.run()
    assert not rig.calls


def test_backend_excludes_competing_clients_and_replay(rig, tmp_path):
    first = bench.Budget(rig.backend, rig.guard(), rig.root)
    other = tmp_path / "other"
    other.mkdir(mode=0o700)
    backend = FakeBackend(rig.backend.path, clock=lambda: rig.now)
    second = bench.Budget(backend, rig.guard(), other)
    first.post("open", HEALTH)
    with pytest.raises(Stop, match="spent"):
        second.post("open", HEALTH)
    with pytest.raises(Stop, match="foreign"):
        backend.exchange(second.owner, 1, "snapshot", {"full": True})
    with pytest.raises(Stop, match="spent"):
        backend.inspect()
    assert rig.rows("SELECT next_step FROM private_run") == [(1,)]


def test_restart_and_fresh_cache_cannot_reset_budget(rig, tmp_path):
    rig.run()
    fresh = tmp_path / "fresh"
    fresh.mkdir(mode=0o700)
    backend = FakeBackend(rig.backend.path, clock=lambda: rig.now)
    with pytest.raises(Stop, match="spent"):
        bench.run(backend, rig.guard(), fresh, PROBE)
    assert not list(fresh.iterdir())
    with pytest.raises(Stop):
        backend.exchange(rig.journal()[0]["owner"], 5, "finish", HEALTH)


def test_wrong_ack_is_rejected_on_server(rig):
    api = bench.Budget(rig.backend, rig.guard(), rig.root)
    api.post("open", HEALTH)
    api.post("snapshot", {"full": True})
    with pytest.raises(Stop, match="foreign receipt"):
        api.post("confirm_cache", {"receipt": "foreign", "sequence": 53})
    assert rig.rows("SELECT acknowledged,next_step FROM private_run") == [(0,2)]


@pytest.mark.parametrize("field,value", [
    ("device","elsewhere"), ("grant","stale"), ("pid",True), ("restarts", -1),
    ("pid",0), ("pid",99), ("restarts",1), ("healthy",False), ("watchdog",False),
    ("v2_off",False), ("queues_clear",False), ("at",997), ("at",1001),
])
def test_monitor_change_blocks_next_effect(rig, field, value):
    def change(op, status, reply):
        rig.sample = replace(rig.sample, **{field:value})
        return status, reply
    rig.after = change
    with pytest.raises(Stop):
        rig.run()
    assert rig.calls == ["open"]


def test_monitor_unavailable_before_claim(rig):
    rig.sample = replace(rig.sample, at=900)
    with pytest.raises(Stop):
        rig.run()
    rig.clean()


def test_fresh_ntp_before_finish(rig):
    def lose_sync(op, status, reply):
        if op == "rejection":
            rig.synchronized = False
        return status, reply
    rig.after = lose_sync
    with pytest.raises(Stop, match="NTP"):
        rig.run()
    assert rig.calls == list(STEPS[:4])
    assert rig.rows("SELECT finished FROM private_run") == [(0,)]


def test_interrupted_frame_closes_camera_and_store(rig, monkeypatch):
    def interrupt(k):
        seen.append(k)
        raise KeyboardInterrupt
    seen = []
    monkeypatch.setattr(bench.NegativeOnly, "step_once", interrupt)
    with pytest.raises(KeyboardInterrupt):
        rig.run()
    [k] = seen
    assert k.camera.image is None and k.api.closed and not k.cfg.face_authorized
    with pytest.raises(sqlite3.ProgrammingError):
        k.store.q("SELECT 1")
    assert len(rig.calls) == 3 and not rig.local("SELECT * FROM outbox_attempts")


def test_frame_cap(rig, monkeypatch):
    frames = []
    monkeypatch.setattr(bench.NegativeOnly, "step_once", lambda k: frames.append(k.camera.read()))
    with pytest.raises(Stop, match="no terminal"):
        rig.run()
    assert len(frames) == 4 and len(rig.calls) == 3


def test_deadline(rig):
    guard = rig.guard()
    rig.now += 60
    rig.sample = replace(rig.sample, at=rig.now)
    with pytest.raises(Stop, match="deadline"):
        bench.run(rig.backend, guard, rig.root, PROBE)
    rig.clean()


@pytest.mark.parametrize("step", STEPS)
def test_process_exit_without_finally(rig, step):
    # No interpreter cleanup, SQLite close or client exception handler in child.
    def crash(op, status, reply):
        if op == step:
            os._exit(73)
        return status, reply
    rig.after = crash
    pid = os.fork()
    if pid == 0:
        try:
            rig.run()
        finally:
            os._exit(74)
    assert os.waitpid(pid, 0)[1] == 73 << 8
    assert rig.outcome() == ("hold-committed-attempt" if step == "rejection" else "hold-lost-reply")
    with pytest.raises(Stop, match="spent"):
        rig.run()
    assert not rig.calls  # no new effects in parent


@pytest.mark.parametrize("case", ["owner", "missing", "truncated", "key", "receipt", "sequence"])
def test_reconciliation_holds_divergence(rig, case):
    rig.run()
    ledger = rig.rows("SELECT * FROM private_run")
    journal = rig.journal()
    attempts = rig.local("SELECT key,status FROM outbox_attempts")
    if case == "owner":
        journal[-1]["owner"] = "other"
    elif case == "missing":
        ledger.clear()
    elif case == "truncated":
        journal.pop(2)
    elif case == "key":
        attempts = [("foreign", "synced")]
    else:
        row = list(ledger[0])
        row[4 if case == "receipt" else 3] = "foreign" if case == "receipt" else 3
        ledger = [tuple(row)]
    with pytest.raises(Stop):
        reconcile(journal, ledger, attempts)
    assert rig.outcome() == "complete"


def test_cache_readback_before_private_ack(rig, monkeypatch):
    original = Store.apply_roster

    def change(store, mode, rows):
        original(store, mode, rows)
        store.db.execute("UPDATE roster SET active=0 WHERE sequence=1")
    monkeypatch.setattr(Store, "apply_roster", change)
    with pytest.raises(Stop):
        rig.run()
    assert rig.calls == ["open", "snapshot"]
    assert rig.rows("SELECT acknowledged FROM private_run") == [(0,)]


def test_final_ntp_loss_after_finish_never_marks_complete(rig):
    def change(op, status, reply):
        if op == "finish":
            rig.synchronized = False
        return status, reply
    rig.after = change
    with pytest.raises(Stop, match="NTP"):
        rig.run()
    assert rig.outcome() == "hold-incomplete"


def test_slow_clock_probe_cannot_hide_stale_monitor(rig):
    guard = rig.guard()

    def slow():
        rig.now += 3
        return True
    guard.ntp = slow
    with pytest.raises(Stop, match="stale"):
        bench.run(rig.backend, guard, rig.root, PROBE)
    rig.clean()


def test_grant_deadline_survives_fresh_client_clock(rig):
    api = bench.Budget(rig.backend, rig.guard(), rig.root)
    api.post("open", HEALTH)
    rig.now += 61
    with pytest.raises(Stop, match="stale"):
        rig.backend.exchange(api.owner, 1, "snapshot", {"full": True})
    assert rig.rows("SELECT next_step FROM private_run") == [(1,)]


def test_policy_substitution_preflight(rig, monkeypatch):
    import isolation
    monkeypatch.setitem(isolation.constants()["recognition"], "matchThreshold", 0.9)
    with pytest.raises(Stop):
        rig.run()
    rig.clean()


@pytest.mark.parametrize("operation,body", [
    ("open", {"ntp": 1, "v1": True}), ("open", {"ntp": True, "v1": False}),
    ("heartbeat", HEALTH), ("punches", {}), ("roster", {"full": True}),
])
def test_server_refuses_first_write(rig, operation, body):
    with pytest.raises(Stop):
        rig.original("fake-owner", 0, operation, body)
    rig.clean()


@pytest.mark.parametrize("field,value", [
    ("punchKey", "any"), ("decision", "approved"), ("candidateWorkerId", "other"),
    ("bestScore", float("nan")), ("bestScore", 1.0), ("extra", {}),
])
def test_server_refuses_modified_attempt(rig, field, value):
    def change(op):
        if op == "rejection":
            raise KeyboardInterrupt
    rig.before = change
    with pytest.raises(KeyboardInterrupt):
        rig.run()
    [(payload,)] = rig.local("SELECT payload FROM outbox_attempts")
    body = json.loads(payload)
    body[field] = value
    with pytest.raises(Stop):
        rig.original(rig.journal()[0]["owner"], 3, "rejection", body)
    assert rig.rows("SELECT next_step,attempt_key FROM private_run") == [(3, None)]
