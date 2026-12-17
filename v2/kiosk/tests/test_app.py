"""Image simulator + fake face kit + fake Convex: the whole kiosk, no camera, network or models."""

import json
import os
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.request
from dataclasses import replace
from pathlib import Path

import cv2
import numpy as np
import pytest

from conftest import Clock, unit
from fake_server import TOKEN, supervisor, worker
from fwg_kiosk import state as S
from fwg_kiosk.app import ENROLL_PENDING, Kiosk
from fwg_kiosk.camera import FileCamera
from fwg_kiosk.config import Config, load_config
from fwg_kiosk.fake_face import embedding_for
from fwg_kiosk.ui import serve

PIN = json.loads((Path(__file__).resolve().parents[2] / "spec/fixtures/pin.json").read_text())["pin"]


@pytest.fixture
def face_png(tmp_path):
    path = tmp_path / "face.png"
    cv2.imwrite(str(path), np.random.default_rng(7).integers(0, 255, (120, 160, 3), dtype=np.uint8))
    return path


def make_cfg(tmp_path, fake, png, **kw) -> Config:
    (tmp_path / "credential").write_text(TOKEN + "\n")
    return Config(server_url=fake.url, credential_file=str(tmp_path / "credential"), data_dir=str(tmp_path / "data"),
                  model_dir=str(tmp_path / "models"), camera=f"image:{png}", face="fwg_kiosk.fake_face:kit",
                  assume_ntp_synced=True, **kw)


def seed(fake, png):
    fake.workers = {"w1": worker("w1", "Ana Ruiz", embedding_for(cv2.imread(str(png))))}
    fake.supervisors = [supervisor()]


def test_enrolled_face_image_uploads_exactly_one_punch(tmp_path, fake, face_png):
    seed(fake, face_png)
    clock = Clock()
    k = Kiosk(make_cfg(tmp_path, fake, face_png), clock=clock,
              camera=FileCamera(str(face_png), still=True, clock=clock, sleep=clock.sleep))
    k.load_kit()
    k.step_once()
    assert k.state.mode == S.DEGRADED  # no roster yet
    assert k.sync.cycle()
    modes = []
    for _ in range(300):  # 30 s of simulated frames at 10 fps
        k.step_once()
        modes.append(k.state.mode)
        if k.state.mode == S.RECORDED and not any(m == S.RECORDED for m in modes[:-1]):
            assert k.store.counts()["queuedPunches"] == 1  # persisted before the success screen
            assert k.state.title.startswith("Welcome, Ana — clocked in ")
    assert k.sync.cycle()
    assert len(fake.punches) == 1
    [p] = fake.punches.values()
    assert (p["workerId"], p["type"], p["source"], p["supervisorId"]) == ("w1", "in", "face", None)
    assert p["modelVersion"] == k.kit.pipeline.model_version and p["clockSynced"] is True
    assert any(a["punchKey"] == p["key"] for a in fake.attempts.values())
    assert k.health()["queuedPunches"] == 0 and k.display()["recent"][0]["name"] == "Ana Ruiz"


def test_unknown_face_is_rejected_with_attempt(tmp_path, fake, face_png):
    fake.workers = {"w1": worker("w1", "Ana Ruiz", embedding_for(np.zeros((2, 2, 3), np.uint8) + 1))}
    clock = Clock()
    k = Kiosk(make_cfg(tmp_path, fake, face_png), clock=clock,
              camera=FileCamera(str(face_png), still=True, clock=clock, sleep=clock.sleep))
    k.load_kit()
    k.sync.cycle()
    for _ in range(4):  # the first frame only adopts the camera generation
        k.step_once()
    assert k.state.mode == S.REJECTED and k.state.title == "Not recognized — see a supervisor"
    k.sync.cycle()
    assert fake.punches == {} and [a["decision"] for a in fake.attempts.values()] == ["rejected_unknown"]


def post(port, path, body, token=None):
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json", "X-Session": token or ""})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        return {"status": e.code, **json.loads(e.read())}


def test_display_supervisor_manual_punch_and_enroll(tmp_path, fake, face_png):
    seed(fake, face_png)
    fake.workers["w2"] = worker("w2", "Bo Chen", None, sequence=2)
    k = Kiosk(make_cfg(tmp_path, fake, face_png), camera=FileCamera(str(face_png), still=True, fps=50))
    k.load_kit()
    k.sync.cycle()
    server = serve(k, 0)
    port = server.server_address[1]
    loop = threading.Thread(target=lambda: [k.step_once() for _ in iter(lambda: k.stopping.is_set(), True)],
                            daemon=True)
    loop.start()
    try:
        html = urllib.request.urlopen(f"http://127.0.0.1:{port}/").read().decode()
        assert "Supervisor" in html
        health = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{port}/healthz").read())
        assert health == {"ok": True, "version": "2.0.0", "state": health["state"]}
        assert post(port, "/manual", {"workerId": "w2"})["status"] == 403  # no session
        assert post(port, "/pin", {"pin": "000000"}) == {"ok": False, "message": "PIN not recognized."}
        r = post(port, "/pin", {"pin": PIN})
        assert r["ok"] and r["name"] == "Dana Lee"
        tok = r["token"]
        assert [w["name"] for w in post(port, "/workers", {}, tok)["workers"]] == ["Ana Ruiz", "Bo Chen"]
        r = post(port, "/manual", {"workerId": "w2", "type": "in"}, tok)
        assert r["ok"] and r["message"].startswith("Clocked in Bo Chen at ")
        r = post(port, "/enroll/submit", {"worker": {"id": "w2", "sequence": 2}, "consentAgeMs": 1000}, tok)
        assert r == {"ok": True, "pendingId": "pe1", "message": f"{ENROLL_PENDING} Reference pe1"}
        assert post(port, "/enroll/recover", {"ack": "pe1"}, tok)["ok"]
        assert "approv" in ENROLL_PENDING and "dashboard" in ENROLL_PENDING
        [(_, body, _)] = [x for x in fake.requests if x[0] == "/enroll/revision"]
        assert body["supervisorId"] == "m1" and body["supervisorPin"] == PIN and body["worker"] == {"id": "w2", "sequence": 2}
        assert len(body["embeddings"]) == 3 and body["consentAgeMs"] >= 1000
        original = fake.r_enroll_revision
        fake.r_enroll_revision = lambda b: (200, {"workerId": "w2", "templateUpdatedAt": 1, "rosterSequence": 1})  # older server
        r = post(port, "/enroll/submit", {"worker": {"id": "w2", "sequence": 2}, "consentAgeMs": 1}, tok)
        assert not r["ok"] and "dashboard" in r["message"]
        fake.r_enroll_revision = original
        assert post(port, "/enroll/recover", {}, tok)["ok"]
        fake.fail["/enroll/revision"] = [403]
        assert post(port, "/enroll/submit", {"worker": {"id": "w2", "sequence": 2}, "consentAgeMs": 1}, tok)["message"] == \
            "Your PIN was not accepted by the server."
        k.api.base = "http://127.0.0.1:9/kiosk/v1"  # offline: no offline enrollment
        assert post(port, "/enroll/submit", {"worker": {"id": "w2", "sequence": 2}, "consentAgeMs": 1}, tok)["message"] == \
            "Check the previous enrollment before retrying. Verify its reference in the dashboard."
        k.api.base = fake.url + "/kiosk/v1"
        assert post(port, "/exit", {}, tok)["ok"] and k.state.mode != S.SUPERVISOR and k.session is None
        assert post(port, "/manual", {"workerId": "w2"}, tok)["status"] == 403  # session ended
        k.sync.cycle()
        [p] = [p for p in fake.punches.values() if p["source"] == "manual"]
        assert (p["workerId"], p["type"], p["supervisorId"], p["score"]) == ("w2", "in", "m1", None)
    finally:
        k.stopping.set()
        loop.join(5)
        server.shutdown()


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_cli_entry_point_uploads_exactly_one_punch(tmp_path, fake, face_png):
    """`fwg-kiosk --config` with the image simulator and fake pipeline against the fake server."""
    seed(fake, face_png)
    port = free_port()
    cfg = make_cfg(tmp_path, fake, face_png)
    (tmp_path / "config.toml").write_text(
        f'server_url = "{cfg.server_url}"\ncredential_file = "{cfg.credential_file}"\n'
        f'data_dir = "{cfg.data_dir}"\nmodel_dir = "{cfg.model_dir}"\ncamera = "{cfg.camera}"\n'
        f'ui_port = {port}\nface = "{cfg.face}"\nassume_ntp_synced = true\nsync_interval_s = 1\n')
    assert load_config(tmp_path / "config.toml").ui_port == port
    proc = subprocess.Popen([sys.executable, "-m", "fwg_kiosk", "--config", str(tmp_path / "config.toml")],
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env={**os.environ})
    try:
        deadline = time.monotonic() + 30
        while not fake.punches and time.monotonic() < deadline:
            time.sleep(0.2)
        assert len(fake.punches) == 1
        time.sleep(4)  # keep scanning the same face: debounced, still one punch
        assert len(fake.punches) == 1
        h = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{port}/healthz").read())
        assert h["ok"] is True
    finally:
        proc.terminate()
        out = proc.communicate(timeout=10)[0].decode()
    assert "Traceback" not in out, out


def test_degraded_reasons_block_scanning_but_not_manual(tmp_path, fake, face_png):
    seed(fake, face_png)
    fake.kiosk["livenessRequired"] = True
    clock = Clock()
    k = Kiosk(make_cfg(tmp_path, fake, face_png), clock=clock,
              camera=FileCamera(str(face_png), still=True, clock=clock, sleep=clock.sleep))
    k.load_kit()
    k.sync.cycle()
    k.step_once()
    assert "liveness_required_unavailable" in k.health()["degraded"] and k.state.mode == S.DEGRADED
    assert k.display()["title"] == "Scanner unavailable — see a supervisor"
    assert k.pin(PIN)["ok"]  # supervisor mode (manual punch) still works
    k.apply_settings({**k.settings, "livenessRequired": False, "modelVersion": "other-model"})
    k.exit_supervisor()
    k.step_once()
    assert "model_version_mismatch" in k.health()["degraded"] and k.state.mode == S.DEGRADED
    k.apply_settings({**k.settings, "modelVersion": k.kit.pipeline.model_version})
    k.step_once()
    assert k.state.mode != S.DEGRADED


def test_supervisor_removed_or_pin_changed_on_sync_ends_the_session(tmp_path, fake, face_png):
    seed(fake, face_png)
    clock = Clock()
    k = Kiosk(make_cfg(tmp_path, fake, face_png), clock=clock,
              camera=FileCamera(str(face_png), still=True, clock=clock, sleep=clock.sleep))
    k.load_kit()
    k.sync.cycle()
    tok = k.pin(PIN)["token"]
    assert k.manual_punch(k.supervisor(tok), "w1", "in")["ok"]
    fake.supervisors.append(supervisor("m2", "Eli Park"))  # an unrelated change keeps the session
    k.sync.cycle()
    assert k.state.mode == S.SUPERVISOR and k.supervisor(tok)
    assert k.manual_punch(k.supervisor(tok), "w1", "out")["ok"]  # queued, not yet uploaded
    fake.supervisors = [supervisor("m2", "Eli Park")]  # m1 deactivated in the dashboard
    k.sync.cycle()
    assert k.state.mode != S.SUPERVISOR and k.session is None and k.supervisor(tok) is None
    k.sync.cycle()
    # both punches upload, including the one queued just before the supervisor was removed
    assert sorted((p["supervisorId"], p["type"]) for p in fake.punches.values()) == [("m1", "in"), ("m1", "out")]

    fake.supervisors = [supervisor()]
    k.sync.cycle()
    tok = k.pin(PIN)["token"]
    fake.supervisors = [{**supervisor(), "pin": {**supervisor()["pin"], "hash": "AAAA"}}]  # PIN changed
    k.sync.cycle()
    assert k.state.mode != S.SUPERVISOR and k.supervisor(tok) is None


def scanning_kiosk(tmp_path, fake, png):
    clock = Clock()
    k = Kiosk(make_cfg(tmp_path, fake, png), clock=clock,
              camera=FileCamera(str(png), still=True, clock=clock, sleep=clock.sleep))
    k.load_kit()
    k.sync.cycle()
    return k, clock


def test_write_time_recheck_uses_the_template_the_match_was_made_against(tmp_path, fake, face_png):
    seed(fake, face_png)
    k, _ = scanning_kiosk(tmp_path, fake, face_png)
    frame = k.latest = k.camera.read()
    ev = k._analyse(frame)
    assert ev.match.worker_id == "w1"
    # re-enrolled between the match and the write: the roster reload swaps the template
    k.store.apply_roster("delta", [worker("w1", "Ana Ruiz", unit(5), sequence=2)])
    k.reload_roster()
    k.state = S.State(mode=S.TRACKING, generation=frame.generation)
    k.dispatch(replace(ev, match=replace(ev.match, approved=True)))
    assert k.state.mode == S.IDLE and k.store.counts()["queuedPunches"] == 0


def test_match_against_an_empty_roster_does_not_crash(tmp_path, fake, face_png):
    k, _ = scanning_kiosk(tmp_path, fake, face_png)
    ev = k._analyse(k.camera.read())
    assert (ev.match.worker_id, ev.match.best) == (None, None)


def test_failed_punch_write_shows_an_error_and_recovers(tmp_path, fake, face_png, monkeypatch):
    seed(fake, face_png)
    k, clock = scanning_kiosk(tmp_path, fake, face_png)

    def boom(**_):
        raise sqlite3.OperationalError("disk I/O error")
    monkeypatch.setattr(k.store, "record_face_punch", boom)
    for _ in range(50):
        k.step_once()
        if k.state.mode == S.REJECTED:
            break
    assert k.state.mode == S.REJECTED and k.state.title == "Punch not saved — see a supervisor"
    k.dispatch(S.Tick(clock() + 10))
    assert k.state.mode == S.IDLE


def test_pin_checked_while_a_sync_drops_the_supervisor_opens_no_session(tmp_path, fake, face_png):
    seed(fake, face_png)
    clock = Clock()
    k = Kiosk(make_cfg(tmp_path, fake, face_png), clock=clock,
              camera=FileCamera(str(face_png), still=True, clock=clock, sleep=clock.sleep))
    k.load_kit()
    k.sync.cycle()
    check = k.pinpad.check

    def slow_check(pin):  # the supervisor is removed while PBKDF2 runs outside the kiosk lock
        result = check(pin)
        fake.supervisors = [supervisor("m2", "Eli Park")]
        k.sync.cycle()
        return result

    k.pinpad.check = slow_check
    r = k.pin(PIN)
    assert not r["ok"] and k.session is None and k.state.mode != S.SUPERVISOR


def test_verified_enrollment_requires_a_pending_reference(monkeypatch, store):
    from itertools import count
    from types import SimpleNamespace

    stamps = count(1)
    monkeypatch.setattr(time, "sleep", lambda _: None)

    class Capture:
        clock = staticmethod(lambda: 0)
        latest = property(lambda _: SimpleNamespace(ts_mono=next(stamps), bgr=None))
        kit = SimpleNamespace(pipeline=SimpleNamespace(
            model_version="synthetic", analyze=lambda _: SimpleNamespace(issue=None, embedding=unit(4))))

    def submit(response):
        def post(path, body):
            assert path == "/enroll/revision"
            assert body["worker"] == {"new": {"name": "Sample"}}
            return response

        capture = Capture()
        capture.api = SimpleNamespace(post=post)
        capture.store = store
        return Kiosk._send_enrollment(capture, {"id": "s1", "pin": PIN}, {"kioskId": "k1", "requestKey": "key"},
                                      {"worker": {"new": {"name": "Sample"}}})

    assert submit({"status": "pending", "pendingId": "request-1"}) == {
        "ok": True, "pendingId": "request-1", "message": f"{ENROLL_PENDING} Reference request-1"}
    for response in ({"status": "pending"}, {"status": "rejected"}, {"workerId": "old"}):
        assert not submit(response)["ok"]
