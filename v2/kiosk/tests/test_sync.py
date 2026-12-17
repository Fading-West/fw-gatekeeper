"""Sync client against the fake Convex kiosk API: every endpoint in CONTRACT 6."""

import pytest

from conftest import sealer, unit
from fake_server import TOKEN, supervisor, worker
from fwg_kiosk.api import Api, ApiError
from fwg_kiosk.config import constants
from fwg_kiosk.store import Store
from fwg_kiosk.sync import Backoff, Sync
from test_store import T0, face

C = constants()
HEALTH = {"cameraOk": True}


def make_sync(store, api, events=None):
    events = events if events is not None else []
    return Sync(store, api, health=lambda: HEALTH, ntp_synced=lambda: True,
                on_roster=lambda: events.append(("reload", sorted(store.templates(C["face"]["modelVersion"])))),
                on_settings=lambda s: events.append(("settings", s["direction"])))


def paths(fake):
    return [p for p, _, _ in fake.requests]


def test_headers_and_heartbeat(fake, store, api):
    make_sync(store, api).cycle()
    path, body, headers = fake.requests[0]
    assert path == "/heartbeat" and body == {"ntpSynced": True, "health": HEALTH}
    assert headers["Authorization"] == f"Bearer {TOKEN}"
    assert headers["Content-Type"] == "application/json"
    assert int(headers[C["kioskProtocol"]["clockHeader"]]) > C["clock"]["minPlausibleEpochMs"]
    assert store.meta("settings")["direction"] == "in"


def test_unauthorized_halts_cycle(fake, store):
    s = make_sync(store, Api(fake.url, lambda: "gkd2_wrong"))
    assert s.cycle() is True  # not a backoff failure: try again next cycle
    assert paths(fake) == ["/heartbeat"] and s.status["authorized"] is False


def test_server_error_backs_off_and_stops_cycle(fake, store, api):
    fake.fail["/heartbeat"] = [503]
    s = make_sync(store, api)
    assert s.cycle() is False and paths(fake) == ["/heartbeat"] and s.status["online"] is False


def test_network_error(store):
    s = make_sync(store, Api("http://127.0.0.1:9", lambda: TOKEN))
    assert s.cycle() is False and s.status["error"] == "NETWORK"


def test_backoff_5s_doubling_to_5min_with_jitter():
    b = Backoff(rand=lambda: 0.5)
    assert [b.next() for _ in range(8)] == [5, 10, 20, 40, 80, 160, 300, 300]
    assert Backoff(rand=lambda: 0.0).next() == pytest.approx(4.0)
    assert Backoff(rand=lambda: 1.0).next() == pytest.approx(6.0)


def test_backoff_survives_days_of_failures():
    b = Backoff(rand=lambda: 0.5)
    b.n = 2000  # ~4 days of failures at 5 min each
    assert b.next() == 300


def test_supervisors_fetched_when_digest_changes(fake, store, api):
    fake.supervisors = [supervisor()]
    s = make_sync(store, api)
    s.cycle()
    assert [x["member_id"] for x in store.supervisors()] == ["m1"]
    s.cycle()
    assert paths(fake).count("/supervisors") == 1
    fake.supervisors = []
    s.cycle()
    assert store.supervisors() == [] and paths(fake).count("/supervisors") == 2


def test_roster_full_then_delta_ack_after_reload(fake, store, api):
    events = []
    fake.workers = {w["id"]: w for w in [worker("w1", "A", unit(1), sequence=1), worker("w2", "B", unit(2), sequence=2)]}
    fake.page_size = 1  # pagination
    s = make_sync(store, api, events)
    fake.on_request = lambda path, body: events.append(("http", path))
    s.cycle()
    assert [e for e in events if e not in (("http", "/supervisors"),) and e[0] != "settings"][:5] == [
        ("http", "/heartbeat"), ("http", "/roster"), ("http", "/roster"), ("reload", ["w1", "w2"]),
        ("http", "/roster/ack")]  # ack only after the matcher reloaded
    assert fake.applied == 2
    roster_bodies = [b for p, b, _ in fake.requests if p == "/roster"]
    assert roster_bodies[0] == {"cursor": None, "full": True} and roster_bodies[1]["receiptId"].startswith("r_")
    # nothing new: no roster call
    n = paths(fake).count("/roster")
    s.cycle()
    assert paths(fake).count("/roster") == n
    # delta: w1 deactivated, w3 added
    fake.workers["w1"] = worker("w1", "A", None, active=False, sequence=3)
    fake.workers["w3"] = worker("w3", "C", unit(3), sequence=4)
    s.cycle()
    assert set(store.templates(C["face"]["modelVersion"])) == {"w2", "w3"} and fake.applied == 4


def test_heartbeat_after_upload_reports_the_drained_queue(fake, store, api):
    fake.workers = {"w1": worker("w1", "A", unit(1))}
    s = Sync(store, api, health=lambda: {**HEALTH, **store.counts()}, ntp_synced=lambda: True,
             on_roster=lambda: None, on_settings=lambda _: None)
    s.cycle()
    face(store, "w1", T0)
    s.cycle()
    beats = [b["health"]["queuedPunches"] for p, b, _ in fake.requests if p == "/heartbeat"]
    assert beats[-2:] == [1, 0] and len(fake.punches) == 1
    s.cycle()  # nothing queued: one heartbeat per cycle as before
    assert [b["health"]["queuedPunches"] for p, b, _ in fake.requests if p == "/heartbeat"][len(beats):] == [0]


def test_wiped_kiosk_gets_full_roster_although_server_saw_an_ack(fake, store, api, tmp_path):
    fake.workers = {"w1": worker("w1", "A", unit(1), sequence=1)}
    make_sync(store, api).cycle()
    fake.workers["w2"] = worker("w2", "B", unit(2), sequence=2)
    fresh = Store(tmp_path / "wiped.db")  # same credential, data dir lost
    make_sync(fresh, api).cycle()
    assert {w["worker_id"] for w in fresh.workers()} == {"w1", "w2"}
    assert [b for p, b, _ in fake.requests if p == "/roster"][-1] == {"cursor": None, "full": True}


def test_roster_full_mode_deletes_absent(fake, store, api):
    store.apply_roster("full", [worker("gone", "Old", unit(9))])
    fake.workers = {"w1": worker("w1", "A", unit(1), sequence=2)}
    make_sync(store, api).cycle()
    assert [w["worker_id"] for w in store.workers()] == ["w1"]


def test_roster_409_restarts_from_cursor_null(fake, store, api):
    fake.workers = {"w1": worker("w1", "A", unit(1))}
    fake.fail["/roster/ack"] = [409]
    make_sync(store, api).cycle()
    bodies = [b for p, b, _ in fake.requests if p == "/roster"]
    assert bodies == [{"cursor": None, "full": True}, {"cursor": None}] and fake.applied == 1


def test_roster_409_twice_still_uploads_punches_and_retries_next_cycle(fake, store, api):
    fake.workers = {"w1": worker("w1", "A", unit(1))}
    s = make_sync(store, api)
    s.cycle()
    key = face(store, "w1", T0).key
    fake.workers["w2"] = worker("w2", "B", unit(2), sequence=2)  # a bulk edit keeps moving the counter
    fake.fail["/roster/ack"] = [409, 409]
    assert s.cycle() is True
    assert key in fake.punches and store.counts()["queuedPunches"] == 0 and store.counts()["queuedAttempts"] == 0
    assert fake.applied == 1
    s.cycle()
    assert fake.applied == 2


def test_roster_not_acked_when_apply_fails(fake, store, api):
    fake.workers = {"w1": worker("w1", "A", unit(1))}
    s = make_sync(store, api)

    def boom():
        raise RuntimeError("reload failed")
    s.on_roster = boom
    assert s.cycle() is False
    assert "/roster/ack" not in paths(fake) and fake.applied is None


def test_punch_upload_per_row_results(fake, store, api):
    fake.workers = {"w1": worker("w1", "A", unit(1)), "w2": worker("w2", "B", unit(2))}
    fake.supervisors = [supervisor()]
    s = make_sync(store, api)
    s.cycle()
    k1 = face(store, "w1", T0).key
    k2 = face(store, "w2", T0).key
    fake.reject[k2] = "IMPLAUSIBLE_TIME"
    k3 = store.record_manual_punch(worker_id="w1", supervisor_id="m1", direction="in", type="out",
                                   occurred_at=T0 + 3_600_000, clock_synced=True, seal=sealer()).key
    fake.drop_results.add(k3)
    s.cycle()
    assert set(fake.punches) == {k1}
    assert [p["key"] for p in store.pending("outbox_punches", 9)] == [k3]  # missing result stays pending
    assert store.counts()["quarantinedPunches"] == 1
    fake.drop_results.clear()
    s.cycle()  # resend: same key, same content -> duplicate -> synced
    assert store.counts() == {"queuedPunches": 0, "queuedAttempts": 0, "quarantinedPunches": 1}
    assert fake.punches[k3]["source"] == "manual" and fake.punches[k3]["supervisorId"] == "m1"
    assert len(fake.attempts) == 2


def test_attempts_wait_until_their_punches_are_uploaded(fake, store, api):
    fake.workers = {"w1": worker("w1", "A", unit(1))}
    s = make_sync(store, api)
    s.cycle()
    key = face(store, "w1", T0).key
    fake.drop_results.add(key)
    s.cycle()
    assert fake.attempts == {} and store.counts()["queuedAttempts"] == 1
    fake.drop_results.clear()
    s.cycle()
    [a] = fake.attempts.values()
    assert a["punchKey"] == key and store.counts()["queuedAttempts"] == 0


def test_attempt_waits_for_a_punch_recorded_after_the_queue_check(fake, store, api, monkeypatch):
    fake.workers = {"w1": worker("w1", "A", unit(1))}
    sync = make_sync(store, api)
    assert sync.cycle()
    original_counts = store.counts
    recorded = []

    def counts_then_scan():
        counts = original_counts()
        if not recorded:
            assert counts["queuedPunches"] == 0
            recorded.append(face(store, "w1", T0).key)
        return counts

    monkeypatch.setattr(store, "counts", counts_then_scan)
    assert sync.cycle()
    assert original_counts()["queuedAttempts"] == 1
    assert fake.attempts == {}

    assert sync.cycle()
    [key] = recorded
    [attempt] = fake.attempts.values()
    assert attempt["punchKey"] == key
    assert key in fake.punches
    assert paths(fake).index("/punches") < paths(fake).index("/attempts")
    assert original_counts()["queuedAttempts"] == 0


def test_punch_batches_of_100_oldest_first(fake, store, api):
    fake.workers = {f"w{i}": worker(f"w{i}", "x", unit(i)) for i in range(150)}
    s = make_sync(store, api)
    s.cycle()
    for i in range(150):
        face(store, f"w{i}", T0 + i)
    s.cycle()
    batches = [b["punches"] for p, b, _ in fake.requests if p == "/punches" and b["punches"]]
    assert [len(b) for b in batches] == [100, 50]
    assert [r["occurredAt"] for r in batches[0] + batches[1]] == sorted(T0 + i for i in range(150))


def test_non_200_on_punches_keeps_rows_pending(fake, store, api):
    fake.workers = {"w1": worker("w1", "A", unit(1))}
    s = make_sync(store, api)
    s.cycle()
    face(store, "w1", T0)
    fake.fail["/punches"] = [500]
    assert s.cycle() is False
    assert store.counts()["queuedPunches"] == 1 and "/attempts" not in paths(fake)[-2:]


def test_enroll_errors_surface_code(fake, api):
    fake.fail["/enroll/revision"] = [409]
    try:
        api.post("/enroll/revision", {})
    except ApiError as e:
        assert e.status == 409 and e.code == "RECEIPT_UNKNOWN"
    else:
        raise AssertionError("expected ApiError")


def test_roster_namesakes_without_employee_ids_keep_distinct_worker_ids(fake, store, api):
    fake.workers = {wid: worker(wid, "Test Person", sequence=i)
                    for i, wid in enumerate(("w1", "w2"), 1)}
    # Also cover an older response omitting the optional field.
    del fake.workers["w1"]["employeeId"]
    fake.supervisors = [supervisor()]  # the server checks the manual punch's sealed PIN (CONTRACT 6.4)
    sync = make_sync(store, api)
    sync.cycle()

    def ids():
        return {w["worker_id"]: w["employee_id"] for w in store.workers()}

    assert ids() == {"w1": None, "w2": None}
    store.record_manual_punch(worker_id="w2", supervisor_id="m1", direction="in", type=None,
                              occurred_at=T0, clock_synced=True, seal=sealer())
    fake.workers["w1"].update(employeeId="0007", sequence=3)
    sync.cycle()
    assert ids() == {"w1": "0007", "w2": None}
    assert [p["workerId"] for p in fake.punches.values()] == ["w2"]
    fake.workers["w1"].update(employeeId=None, sequence=4)
    sync.cycle()
    assert ids() == {"w1": None, "w2": None}
    assert fake.applied == 4


def test_optional_metadata_full_delta_and_bad_update_rollback(fake, store, api):
    fake.workers = {key: worker(key, "Synthetic Same", sequence=i)
                    for i, key in enumerate(("a", "b", "c"), 1)}
    a, b, c = fake.workers.values()
    del a["department"], a["employeeId"]
    b.update(department=None, employeeId=None, active=False)
    c.update(department="  ", employeeId="  ")
    sync = make_sync(store, api)
    assert sync.cycle()
    assert all(w["department"] == "" and w["employee_id"] is None for w in store.workers())
    assert {w["worker_id"]: w["active"] for w in store.workers()} == {"a": 1, "b": 0, "c": 1}
    a.update(department=" Demo ", employeeId="0001", sequence=4)
    assert sync.cycle()
    del a["department"], a["employeeId"]
    a.update(sequence=5, active=False)
    assert sync.cycle()

    def row():
        return next(w for w in store.workers() if w["worker_id"] == "a")

    assert (row()["department"], row()["employee_id"], row()["active"]) == ("Demo", "0001", 0)
    a.update(department=None, employeeId=" ", sequence=6)
    c.update(department=42, sequence=7)
    assert not sync.cycle()
    assert fake.applied == 5 and row()["department"] == "Demo"
    c.update(department="")
    assert sync.cycle()
    assert fake.applied == 7 and row()["department"] == "" and row()["employee_id"] is None


def test_restored_cache_behind_server_ack_gets_full_refresh(fake, store, api):
    store.apply_roster("full", [worker("w1", "A", unit(1))], 1)
    fake.applied = 2
    fake.workers = {"w1": worker("w1", "A", active=False, sequence=2)}
    assert make_sync(store, api).cycle()
    assert [b for p, b, _ in fake.requests if p == "/roster"] == [{"cursor": None, "full": True}]
    assert not store.templates(C["face"]["modelVersion"])


def test_mixed_receipt_pages_leave_cache_untouched(store):
    pages = iter([
        dict(receipt=dict(id="r", sequence=2), mode="full", workers=[worker("w1", "Twin")], done=False, cursor="1"),
        dict(receipt=dict(id="s", sequence=3), mode="full", workers=[worker("w2", "Twin", sequence=3)], done=True),
    ])

    class Pages:
        def post(self, path, body):
            assert path == "/roster"
            return next(pages)

    with pytest.raises(ValueError, match="receipt changed"):
        make_sync(store, Pages()).sync_roster()
    assert not store.workers() and not store.meta("roster_applied")


def test_retry_results_park_the_row_without_a_loop_and_attempts_still_upload(fake, store, api, wall):
    """CONTRACT 6.4 "retry": one request, the row waits for its retry_at, and nothing else waits for it."""
    from test_store import roster_row
    store.apply_roster("full", [roster_row("w1", unit(1))])
    manual = store.record_manual_punch(worker_id="w1", supervisor_id="m1", direction="in", type="in",
                                       occurred_at=T0, clock_synced=True, seal=sealer()).key
    # a newer revision than the local seed row: same-revision rows with other content are refused as conflicting
    fake.workers = {"w1": worker("w1", "Ana", unit(1), sequence=2)}
    fake.supervisors = [supervisor()]
    face(store, "w1", T0 + 3_600_000)
    fake.retry[manual] = {"code": "PIN_LOCKED", "retryAfterMs": 600_000}
    s = make_sync(store, api)
    assert s.cycle() is True
    assert paths(fake).count("/punches") == 1 and "/attempts" in paths(fake)
    assert len(fake.punches) == 1 and len(fake.attempts) == 1  # the face punch and its attempt
    assert store.counts()["queuedPunches"] == 1 and store.rejected_groups() == []
    fake.requests.clear()
    s.cycle()  # not due yet: not sent again
    assert "/punches" not in paths(fake)
    del fake.retry[manual]
    wall.ms += 600_000
    s.cycle()
    assert manual in fake.punches and store.counts()["queuedPunches"] == 0
