"""Synthetic captures and local SQLite only."""
from itertools import count
from types import SimpleNamespace
import threading

from conftest import unit
from fwg_kiosk.api import ApiError
from fwg_kiosk.app import Kiosk
from fwg_kiosk.store import Store


def setup_capture(store, monkeypatch, post):
    stamps = count(1)
    monkeypatch.setattr("time.sleep", lambda _: None)

    class Capture(Kiosk):
        latest = property(lambda _: SimpleNamespace(ts_mono=next(stamps), bgr=None))

    k = Capture.__new__(Capture)
    k.settings = {"kioskId": "k1"}
    k.clock = lambda: 0
    k.kit = SimpleNamespace(pipeline=SimpleNamespace(
        model_version="synthetic", analyze=lambda _: SimpleNamespace(issue=None, embedding=unit(4))))
    k.api = SimpleNamespace(post=post)
    k.store = store
    k.enrollment_lock = threading.Lock()
    sup = {"id": "s1", "pin": "synthetic", "token": "test"}
    k.supervisor = lambda _: sup
    return k, sup


def test_unconfirmed_request_survives_restart_and_recovers_without_recapture(store, monkeypatch):
    calls = []

    def post(path, body):
        assert path == "/enroll/revision"
        calls.append(body)
        if len(calls) == 1:
            raise ApiError(0, "NETWORK")
        return {"status": "pending", "pendingId": "ref"}

    k, sup = setup_capture(store, monkeypatch, post)
    request = {"worker": {"new": {"name": "Twin"}}, "consentAgeMs": 10}
    assert not k.enrollment(sup, request)["ok"]
    k.store = Store(store.db.execute("PRAGMA database_list").fetchone()[2])
    assert set(k.store.meta("enrollment_request")) == {"supervisorId", "requestKey", "kioskId"}
    assert not k.enrollment(sup, request)["ok"]
    assert not k.enrollment(dict(sup, id="other"), {}, recover=True)["ok"]
    assert len(calls) == 1
    k.kit = None
    assert k.enrollment(sup, {}, recover=True)["pendingId"] == "ref"
    assert calls[0]["requestKey"] == calls[1]["requestKey"]
    assert calls[1]["recover"] and "embeddings" not in calls[1] and "worker" not in calls[1]
    assert not k.enrollment(sup, request)["ok"]
    assert k.enrollment(sup, {"ack": "ref"}, recover=True)["ok"]
    assert k.store.meta("enrollment_request") is None


def test_stale_or_busy_capture_never_posts(store, monkeypatch):
    calls = []
    k, sup = setup_capture(store, monkeypatch, lambda *args: calls.append(args))
    store.apply_roster("full", [{"id": "a", "name": "Twin", "active": True, "sequence": 2}])
    for worker in [{"id": "a"}, {"id": "a", "sequence": 1}, {"id": "a", "sequence": 2, "new": {"name": "Twin"}}]:
        assert not k.enrollment(sup, {"worker": worker, "consentAgeMs": 1})["ok"]
    with k.enrollment_lock:
        assert not k.enrollment(sup, {"worker": {"id": "a", "sequence": 2}, "consentAgeMs": 1})["ok"]
    assert not calls
