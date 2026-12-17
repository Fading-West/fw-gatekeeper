"""SQLite outbox: write-time re-check, direction (R-PUNCH-05), debounce (R-PUNCH-06), retention."""

import base64
import threading
from pathlib import Path

from conftest import sealer, unit
from fwg_kiosk.config import constants
from fwg_kiosk.store import Store

C = constants()
MODEL = C["face"]["modelVersion"]
HOUR, MIN = 3_600_000, 60_000
T0 = 1_765_390_000_000


def roster_row(wid, vec, active=True, seq=1, model=MODEL):
    t = {"modelVersion": model, "embedding": base64.b64encode(vec.tobytes()).decode()} if vec is not None else None
    return {"id": wid, "name": f"Worker {wid}", "employeeId": None, "department": "Paint", "active": active,
            "sequence": seq, "template": t}


def face(store, wid, at, direction="auto", template=None):
    tmpl = template if template is not None else store.templates(MODEL)[wid]
    return store.record_face_punch(
        worker_id=wid, template=tmpl, direction=direction, occurred_at=at,
        punch={"score": 0.7, "margin": 0.3, "liveness": "not_checked", "clockSynced": True, "modelVersion": MODEL},
        attempt={"occurredAt": at, "decision": "accepted", "candidateWorkerId": wid, "bestScore": 0.7,
                 "secondScore": 0.4, "margin": 0.3, "threshold": 0.45, "minMargin": 0.08,
                 "modelVersion": MODEL, "liveness": "not_checked"})


def test_face_punch_persists_punch_and_linked_attempt(store):
    store.apply_roster("full", [roster_row("w1", unit(1))])
    out = face(store, "w1", T0, "in")
    assert (out.status, out.type, out.name) == ("created", "in", "Worker w1")
    [p] = store.pending("outbox_punches", 100)
    [a] = store.pending("outbox_attempts", 100)
    assert p["key"] == out.key and p["source"] == "face" and p["supervisorId"] is None and p["score"] == 0.7
    assert a["punchKey"] == out.key and a["decision"] == "accepted"
    # durable: a fresh connection (as after a power cut) sees the row
    assert Store(store.db.execute("PRAGMA database_list").fetchone()[2]).pending("outbox_punches", 9)[0] == p


def test_write_time_recheck_discards_changed_or_inactive_worker(store):
    old = unit(1)
    store.apply_roster("full", [roster_row("w1", old)])
    store.apply_roster("delta", [roster_row("w1", unit(2), seq=2)])  # re-enrolled during recognition
    assert face(store, "w1", T0, template=old.tobytes()).status == "discarded"
    store.apply_roster("delta", [roster_row("w1", None, active=False, seq=3)])
    assert face(store, "w1", T0, template=unit(2).tobytes()).status == "discarded"
    assert face(store, "nobody", T0, template=b"x").status == "discarded"
    assert store.pending("outbox_punches", 9) == []


def test_fixed_direction_kiosks(store):
    store.apply_roster("full", [roster_row("w1", unit(1))])
    assert face(store, "w1", T0, "out").type == "out"
    assert face(store, "w1", T0 + HOUR, "in").type == "in"


def test_auto_direction_r_punch_05(store):
    stale = C["recognition"]["autoDirectionStaleHours"] * HOUR
    store.apply_roster("full", [roster_row("w1", unit(1))])
    assert face(store, "w1", T0).type == "in"  # no history
    assert face(store, "w1", T0 + 8 * HOUR).type == "out"  # last was in, 8 h ago
    assert face(store, "w1", T0 + 9 * HOUR).type == "in"  # last was out
    assert face(store, "w1", T0 + 9 * HOUR + stale).type == "out"  # exactly 16 h still closes
    assert face(store, "w1", T0 + 30 * HOUR).type == "in"
    assert face(store, "w1", T0 + 30 * HOUR + stale + 1).type == "in"  # > 16 h: new clock-in


def test_auto_direction_counts_manual_punches(store):
    store.apply_roster("full", [roster_row("w1", unit(1))])
    store.record_manual_punch(worker_id="w1", supervisor_id="m1", direction="auto", type=None,
                              occurred_at=T0, clock_synced=True, seal=sealer())
    assert face(store, "w1", T0 + HOUR).type == "out"


def test_debounce_r_punch_06(store):
    debounce = C["recognition"]["debounceMinutes"] * MIN
    store.apply_roster("full", [roster_row("w1", unit(1)), roster_row("w2", unit(2))])
    assert face(store, "w1", T0).status == "created"
    again = face(store, "w1", T0 + debounce - 1)
    assert again.status == "debounced" and again.occurred_at == T0
    assert face(store, "w2", T0 + 1).status == "created"  # other workers unaffected
    assert face(store, "w1", T0 + debounce).status == "created"
    assert len(store.pending("outbox_punches", 9)) == 3
    attempts = store.pending("outbox_attempts", 9)
    assert len(attempts) == 3 and all(a["punchKey"] for a in attempts)  # debounced: no write


def test_quarantined_punches_do_not_debounce_or_set_direction(store):
    store.apply_roster("full", [roster_row("w1", unit(1))])
    refused = face(store, "w1", T0)
    store.apply_results("outbox_punches", [{"key": refused.key, "status": "rejected", "code": "IMPLAUSIBLE_TIME"}])
    again = face(store, "w1", T0 + MIN)
    assert (again.status, again.type) == ("created", "in")


def test_debounce_and_direction_are_atomic_under_concurrency(store):
    """Two threads approving the same worker at once: exactly one punch (BEGIN IMMEDIATE)."""
    store.apply_roster("full", [roster_row("w1", unit(1))])
    outs, barrier = [], threading.Barrier(8)

    def go(i):
        barrier.wait()
        outs.append(face(store, "w1", T0 + i).status)

    threads = [threading.Thread(target=go, args=(i,)) for i in range(8)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert sorted(outs) == ["created"] + ["debounced"] * 7


def test_manual_punch_carries_supervisor_and_no_score(store):
    store.apply_roster("full", [roster_row("w1", None, active=False)])  # deactivated still allowed
    out = store.record_manual_punch(worker_id="w1", supervisor_id="m12", direction="in", type="out",
                                    occurred_at=T0, clock_synced=False, seal=sealer())
    [p] = store.pending("outbox_punches", 9)
    assert out.status == "created" and p["source"] == "manual" and p["supervisorId"] == "m12"
    assert p["type"] == "out" and p["score"] is None and p["margin"] is None and p["modelVersion"] is None
    assert p["clockSynced"] is False


def test_results_per_row(store):
    store.apply_roster("full", [roster_row("w1", unit(1))])
    keys = [face(store, "w1", T0 + i * HOUR).key for i in range(4)]
    store.apply_results("outbox_punches", [
        {"key": keys[0], "status": "created"}, {"key": keys[1], "status": "duplicate"},
        {"key": keys[2], "status": "rejected", "code": "IMPLAUSIBLE_TIME"}])  # keys[3]: no result
    assert [p["key"] for p in store.pending("outbox_punches", 9)] == [keys[3]]
    assert store.counts() == {"queuedPunches": 1, "queuedAttempts": 4, "quarantinedPunches": 1}
    row = store.q("SELECT status, code FROM outbox_punches WHERE key=?", keys[2])[0]
    assert (row["status"], row["code"]) == ("quarantined", "IMPLAUSIBLE_TIME")
    # a later "created" for a quarantined row never revives it
    store.apply_results("outbox_punches", [{"key": keys[2], "status": "created"}])
    assert store.counts()["quarantinedPunches"] == 1


def test_retention_synced_30_days_quarantined_90(store, wall):
    store.apply_roster("full", [roster_row("w1", unit(1))])
    k1, k2, k3 = (face(store, "w1", T0 + i * HOUR).key for i in range(3))
    store.apply_results("outbox_punches", [{"key": k1, "status": "created"},
                                           {"key": k2, "status": "rejected", "code": "UNKNOWN_WORKER"}])
    day = 86_400_000
    wall.ms += C["kioskProtocol"]["localHistoryRetentionDays"] * day
    store.prune()
    assert store.q("SELECT count(*) n FROM outbox_punches")[0]["n"] == 3  # exactly 30 days: kept
    wall.ms += 1
    store.prune()
    assert {r["key"] for r in store.q("SELECT key FROM outbox_punches")} == {k2, k3}
    wall.ms += (C["kioskProtocol"]["quarantineRetentionDays"] - 30) * day
    store.prune()
    assert {r["key"] for r in store.q("SELECT key FROM outbox_punches")} == {k3}  # pending never pruned


def test_roster_apply_delta_full_and_inactive(store):
    store.apply_roster("full", [roster_row("w1", unit(1)), roster_row("w2", unit(2))])
    assert set(store.templates(MODEL)) == {"w1", "w2"}
    store.apply_roster("delta", [roster_row("w3", unit(3), seq=2), roster_row("w1", unit(1), active=False, seq=3)])
    assert set(store.templates(MODEL)) == {"w2", "w3"}
    assert store.q("SELECT embedding FROM roster WHERE worker_id='w1'")[0]["embedding"] is None
    store.apply_roster("full", [roster_row("w3", unit(3), seq=2)], receipt_sequence=4)
    assert [w["worker_id"] for w in store.workers()] == ["w3"]
    store.apply_roster("delta", [roster_row("w4", unit(4), seq=5, model="other-model")])
    assert set(store.templates(MODEL)) == {"w3"}  # R-BIO-05: other model versions never match
    assert store.meta("roster_applied") is True


def test_no_image_columns(store):
    cols = {r["name"] for t in ("roster", "outbox_punches", "outbox_attempts")
            for r in store.q(f"PRAGMA table_info({t})")}
    assert not cols & {"photo", "image", "jpeg", "frame"}


def test_sparse_full_refresh_retains_only_same_worker_metadata(store):
    old = dict(roster_row("old", unit(1)), employeeId="0001")
    store.apply_roster("full", [old, roster_row("removed", unit(2))])
    rows = [roster_row("old", None, active=False, seq=3), roster_row("other", None, seq=4)]
    for row in rows:
        row["name"] = "Same"
        del row["department"], row["employeeId"]
    store.apply_roster("full", rows)
    assert {w["worker_id"]: (w["employee_id"], w["department"], w["active"]) for w in store.workers()} == {
        "old": ("0001", "Paint", 0), "other": (None, "", 1)}
    assert store.templates(MODEL) == {}


def test_sparse_transfer_hides_ambiguous_labels_without_losing_deactivation(store):
    a = dict(roster_row("a", unit(1)), name="Same", employeeId="0007")
    b = dict(roster_row("b", None, seq=2), name="Same")
    store.apply_roster("full", [a, b])
    del a["employeeId"]
    a.update(sequence=3, active=False)
    b.update(sequence=4, employeeId="0007")
    store.apply_roster("delta", [a, b])
    assert [(w["worker_id"], w["active"], w["employee_id"]) for w in store.workers()] == [
        ("a", 0, None), ("b", 1, None)]
    assert not store.templates(MODEL)
    store.apply_roster("delta", [dict(a, employeeId=None, sequence=5)])
    assert store.workers()[1]["employee_id"] == "0007"


def test_stale_or_conflicting_receipts_fail_atomically_across_restart(store):
    import pytest
    path = store.db.execute("PRAGMA database_list").fetchone()[2]
    a = roster_row("A", None, active=False, seq=8)
    store.apply_roster("full", [a], 8)
    store = Store(path)
    store.apply_roster("delta", [a], 8)  # lost acknowledgement
    before = store.workers()
    for mode, rows, seq in [
        ("delta", [dict(a, active=True, sequence=7)], 9),
        ("full", [dict(a, active=True)], 8),
        ("full", [], 7),
        ("full", [], 8),
        ("delta", [dict(a, sequence=True)], 9),
        ("delta", [dict(a, sequence=10)], 9),
        ("full", [dict(a, sequence=9), dict(a, sequence=10)], 10),
        ("delta", [roster_row("B", unit(2), seq=9), dict(a, active=True)], 9),
    ]:
        with pytest.raises(ValueError):
            store.apply_roster(mode, rows, seq)
        assert store.workers() == before and store.meta("roster_sequence") == 8
        assert not store.templates(MODEL)


def test_old_sparse_employee_label_stays_hidden_after_new_holder_clears(store):
    a = dict(roster_row("a", None), employeeId="007")
    b = roster_row("b", None, seq=2)
    store.apply_roster("full", [a, b])
    del a["employeeId"]
    store.apply_roster("delta", [dict(a, sequence=3), dict(b, sequence=4, employeeId="007")])
    store = Store(store.db.execute("PRAGMA database_list").fetchone()[2])
    store.apply_roster("delta", [dict(b, sequence=5)])
    assert [r["employee_id"] for r in store.workers()] == [None, None]
    assert store.q("SELECT employee_id FROM roster WHERE worker_id='a'")[0][0] == "007"
    store.apply_roster("delta", [dict(a, sequence=6, employeeId="007")])
    assert store.workers()[0]["employee_id"] == "007"


# ------------------------------------------------------------------ secure delete (R-BIO-04)
def disk_bytes(path) -> bytes:
    """Everything SQLite left on disk for this database: the main file and its WAL."""
    out = b""
    for suffix in ("", "-wal"):
        f = Path(str(path) + suffix)
        if f.exists():
            out += f.read_bytes()
    return out


def test_purged_template_bytes_are_gone_from_db_and_wal(tmp_path):
    import numpy as np

    path = tmp_path / "kiosk.db"
    store = Store(path)
    secret = np.frombuffer(np.random.default_rng(99).bytes(2048), dtype="<f4").copy()
    keep = unit(5)
    store.apply_roster("full", [roster_row("w1", secret), roster_row("w2", keep, seq=2)])
    face(store, "w2", T0)  # unrelated writes around the purge
    assert secret.tobytes()[:64] in disk_bytes(path)
    # purge arrives as an inactive row without a template (CONTRACT 6.2)
    store.apply_roster("delta", [roster_row("w1", None, active=False, seq=3)])
    on_disk = disk_bytes(path)
    for i in range(0, 2048, 256):  # no 32-byte run of the template survives anywhere
        assert secret.tobytes()[i:i + 32] not in on_disk
    assert keep.tobytes()[:64] in on_disk  # the other worker's template is still there
    assert Path(str(path) + "-wal").stat().st_size == 0
    # a full roster that drops a worker scrubs it too
    store.apply_roster("full", [roster_row("w1", None, active=False, seq=4)])
    assert keep.tobytes()[:32] not in disk_bytes(path)


def test_old_kiosk_pin_hashes_are_dropped_and_overwritten(tmp_path):
    import sqlite3

    path = tmp_path / "kiosk.db"
    old_hash = "sWZT99ztHmcdueqMtil0hFLTwDtz8TEwzPncwNrMsx4="
    db = sqlite3.connect(path)
    db.execute("PRAGMA journal_mode=WAL")
    db.executescript("CREATE TABLE supervisors(member_id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL,"
                     " salt TEXT NOT NULL, hash TEXT NOT NULL, iterations INTEGER NOT NULL);"
                     "CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);")
    db.execute("INSERT INTO supervisors VALUES ('m1','Dana','supervisor','EBESExQVFhcYGRobHB0eHw==',?,60000)", (old_hash,))
    db.execute("""INSERT INTO meta VALUES ('supervisors_digest', '"abc"')""")
    db.commit()
    db.close()
    store = Store(path)
    assert store.supervisors() == [] and store.meta("supervisors_digest") is None  # refetched next sync
    assert old_hash.encode() not in disk_bytes(path)
    # a server that still sends hashes (no verifier) stores nothing
    store.replace_supervisors([{"memberId": "m1", "name": "Dana", "role": "supervisor",
                                "pin": {"algorithm": "pbkdf2-sha256", "iterations": 60000, "salt": "x", "hash": old_hash}}], "d", None)
    assert store.supervisors() == [] and store.sealing_key() is None


def test_rejected_groups_count_refused_punches_by_reason(store, wall):
    store.apply_roster("full", [roster_row("w1", unit(1)), roster_row("w2", unit(2), seq=2)])
    keys = [store.record_manual_punch(worker_id="w1", supervisor_id="m1", direction="in", type="in",
                                      occurred_at=T0 + i * HOUR, clock_synced=True, seal=sealer()).key for i in range(3)]
    fk = face(store, "w2", T0).key
    wall.ms += 1000
    store.apply_results("outbox_punches", [{"key": k, "status": "rejected", "code": "PIN_INVALID"} for k in keys])
    wall.ms += 1000
    store.apply_results("outbox_punches", [{"key": fk, "status": "rejected", "code": "IMPLAUSIBLE_TIME"}])
    assert store.rejected_groups() == [
        {"code": "IMPLAUSIBLE_TIME", "source": "face", "count": 1, "lastAt": wall.ms},
        {"code": "PIN_INVALID", "source": "manual", "count": 3, "lastAt": wall.ms - 1000},
    ]


# ------------------------------------------------------------------ security review fixes (PR #399)
def test_retry_rows_wait_with_backoff_and_are_never_counted_as_refused(store, wall):
    """CONTRACT 6.4 "retry" (PIN_LOCKED, PIN_CHECK_UNAVAILABLE): kept and sent again later, never quarantined."""
    K = C["kioskProtocol"]
    store.apply_roster("full", [roster_row("w1", unit(1))])
    key = store.record_manual_punch(worker_id="w1", supervisor_id="m1", direction="in", type="in",
                                    occurred_at=T0, clock_synced=True, seal=sealer()).key
    lock_ms = 10 * MIN
    store.apply_results("outbox_punches", [{"key": key, "status": "retry", "code": "PIN_LOCKED", "retryAfterMs": lock_ms}])
    assert store.pending("outbox_punches", 9) == [] and store.due_punches() == 0  # not before the lockout ends
    assert store.counts() == {"queuedPunches": 1, "queuedAttempts": 0, "quarantinedPunches": 0}
    assert store.rejected_groups() == [] and store.waiting_groups() == [{"code": "PIN_LOCKED", "count": 1}]
    wall.ms += lock_ms - 1
    assert store.pending("outbox_punches", 9) == []
    wall.ms += 1
    assert [p["key"] for p in store.pending("outbox_punches", 9)] == [key]
    # each further retry waits longer: retryBaseSeconds doubling (with up to 20% jitter), capped
    store.apply_results("outbox_punches", [{"key": key, "status": "retry", "code": "PIN_CHECK_UNAVAILABLE"}])
    wall.ms += 2 * K["retryBaseSeconds"] * 1000 - 1
    assert store.pending("outbox_punches", 9) == []
    wall.ms += int(0.2 * 2 * K["retryBaseSeconds"] * 1000) + 1
    assert len(store.pending("outbox_punches", 9)) == 1
    assert store.retry_delay_ms(50, None) <= K["retryMaxSeconds"] * 1200
    # a permanent answer later quarantines it once
    store.apply_results("outbox_punches", [{"key": key, "status": "rejected", "code": "PIN_INVALID"}])
    assert store.waiting_groups() == [] and [g["count"] for g in store.rejected_groups()] == [1]


def test_an_outbox_from_before_retries_is_migrated(tmp_path):
    import sqlite3

    path = tmp_path / "kiosk.db"
    db = sqlite3.connect(path)
    db.executescript("CREATE TABLE outbox_punches(key TEXT PRIMARY KEY, worker_id TEXT NOT NULL,"
                     " occurred_at INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL,"
                     " code TEXT, created_at INTEGER NOT NULL, synced_at INTEGER);")
    db.execute("""INSERT INTO outbox_punches VALUES ('k1','w1',1,'in','{"key":"k1"}','pending',NULL,1,NULL)""")
    db.commit()
    db.close()
    store = Store(path)
    assert [p["key"] for p in store.pending("outbox_punches", 9)] == ["k1"]
    store.apply_results("outbox_punches", [{"key": "k1", "status": "retry", "code": "PIN_LOCKED"}])
    assert store.pending("outbox_punches", 9) == [] and store.counts()["queuedPunches"] == 1


def test_leaving_the_hash_table_vacuums_old_free_pages(tmp_path):
    """Pages freed before secure_delete existed (old templates, old hashes) are scrubbed by a one-time VACUUM."""
    import sqlite3

    path = tmp_path / "kiosk.db"
    old_template = bytes(range(256)) * 8
    db = sqlite3.connect(path)
    db.execute("PRAGMA secure_delete=OFF")  # as the old kiosk software ran (some SQLite builds default to ON)
    db.executescript("CREATE TABLE supervisors(member_id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL,"
                     " salt TEXT NOT NULL, hash TEXT NOT NULL, iterations INTEGER NOT NULL);"
                     "CREATE TABLE roster(worker_id TEXT PRIMARY KEY, name TEXT NOT NULL, employee_id TEXT,"
                     " department TEXT NOT NULL, active INTEGER NOT NULL, sequence INTEGER NOT NULL, model_version TEXT,"
                     " embedding BLOB);"
                     "CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);")
    db.executemany("INSERT INTO roster VALUES (?, 'x', NULL, 'Paint', 1, 1, 'm', ?)",
                   [(f"w{i}", old_template) for i in range(60)])
    db.commit()
    db.execute("DELETE FROM roster")  # an old kiosk's purge: without secure_delete the bytes stay in free pages
    db.commit()
    db.close()
    assert old_template[:64] in disk_bytes(path)
    Store(path)
    assert old_template[:64] not in disk_bytes(path)


def test_a_141d095_database_upgrades_keeping_roster_watermarks_enrollment_and_queue(tmp_path):
    """Kiosks in the field run the 141d095 schema: PIN hashes, no retry columns, and revision/enrollment meta.

    Opening it drops only the hashes (refetched as verifiers), adds the retry columns, and keeps the roster,
    its replay watermark and hidden labels, an interrupted enrollment awaiting recovery, and every queued row.
    """
    import json
    import sqlite3

    import pytest

    path = tmp_path / "kiosk.db"
    old_hash = "sWZT99ztHmcdueqMtil0hFLTwDtz8TEwzPncwNrMsx4="
    enrollment = {"requestKey": "rk1", "kioskId": "k1", "supervisorId": "m1", "pendingId": "pe1"}
    db = sqlite3.connect(path)
    db.execute("PRAGMA journal_mode=WAL")
    db.executescript("""
CREATE TABLE roster(worker_id TEXT PRIMARY KEY, name TEXT NOT NULL, employee_id TEXT,
  department TEXT NOT NULL, active INTEGER NOT NULL, sequence INTEGER NOT NULL, model_version TEXT, embedding BLOB);
CREATE TABLE supervisors(member_id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL,
  salt TEXT NOT NULL, hash TEXT NOT NULL, iterations INTEGER NOT NULL);
CREATE TABLE outbox_punches(key TEXT PRIMARY KEY, worker_id TEXT NOT NULL,
  occurred_at INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL,
  code TEXT, created_at INTEGER NOT NULL, synced_at INTEGER);
CREATE INDEX punches_by_worker ON outbox_punches(worker_id, occurred_at);
CREATE TABLE outbox_attempts(key TEXT PRIMARY KEY, payload TEXT NOT NULL, status TEXT NOT NULL,
  code TEXT, created_at INTEGER NOT NULL, synced_at INTEGER);
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
""")
    tmpl = unit(1).tobytes()
    db.executemany("INSERT INTO roster VALUES (?,?,?,?,?,?,?,?)", [
        ("a", "Same", "0007", "Paint", 1, 3, MODEL, tmpl), ("b", "Same", "0007", "", 1, 4, MODEL, None)])
    db.execute("INSERT INTO supervisors VALUES ('m1','Dana','supervisor','EBESExQVFhcYGRobHB0eHw==',?,60000)", (old_hash,))
    db.execute("INSERT INTO outbox_punches VALUES ('p1','a',?,'in',?,'pending',NULL,?,NULL)",
               (T0, json.dumps({"key": "p1", "workerId": "a", "source": "face"}), T0))
    db.execute("INSERT INTO outbox_attempts VALUES ('t1', ?, 'pending', NULL, ?, NULL)", (json.dumps({"key": "t1"}), T0))
    db.executemany("INSERT INTO meta VALUES (?, ?)", [(k, json.dumps(v)) for k, v in {
        "roster_sequence": 4, "roster_hidden": ["a"], "roster_sparse": ["a"], "roster_applied": True,
        "enrollment_request": enrollment, "supervisors_digest": "abc", "settings": {"kioskId": "k1"}}.items()])
    db.commit()
    db.close()

    store = Store(path)
    assert store.supervisors() == [] and store.meta("supervisors_digest") is None and store.sealing_key() is None
    assert old_hash.encode() not in disk_bytes(path)
    assert store.meta("enrollment_request") == enrollment and store.meta("settings") == {"kioskId": "k1"}
    assert (store.meta("roster_sequence"), store.meta("roster_hidden"), store.meta("roster_sparse")) == (4, ["a"], ["a"])
    assert [(w["worker_id"], w["employee_id"], w["sequence"]) for w in store.workers()] == [("a", None, 3), ("b", None, 4)]
    assert set(store.templates(MODEL)) == {"a"}
    assert [p["key"] for p in store.pending("outbox_punches", 9)] == ["p1"]
    assert [a["key"] for a in store.pending("outbox_attempts", 9)] == ["t1"]
    with pytest.raises(ValueError):  # the replay watermark still guards the cache
        store.apply_roster("full", [roster_row("a", unit(1), seq=3)], 3)
    store.apply_results("outbox_punches", [{"key": "p1", "status": "retry", "code": "PIN_CHECK_UNAVAILABLE"}])
    assert store.pending("outbox_punches", 9) == [] and store.waiting_groups() == [{"code": "PIN_CHECK_UNAVAILABLE", "count": 1}]
    # reopening is a no-op: the upgrade ran once
    store.db.close()
    again = Store(path)
    assert again.meta("enrollment_request") == enrollment and again.counts()["queuedPunches"] == 1
    assert {r["name"] for r in again.q("PRAGMA table_info(supervisors)")} >= {"bits", "verifier"}
