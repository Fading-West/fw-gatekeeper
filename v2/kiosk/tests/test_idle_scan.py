"""Idle scanning: look less often while nobody is there, at every frame as soon as a face is seen."""

from types import SimpleNamespace

import numpy as np
import pytest

from conftest import Clock, unit
from fake_server import TOKEN, worker
from fwg_kiosk import app, state as S
from fwg_kiosk.app import BLANK_S, IDLE_AFTER_S, IDLE_SCAN_S, Kiosk
from fwg_kiosk.camera import Frame
from fwg_kiosk.config import Config, constants

FPS = 30
FRAME_S = 1 / FPS
LOOK_S = 0.1  # simulated time one analysis takes
SCENE = np.random.default_rng(5).integers(0, 255, (48, 64, 3), dtype=np.uint8)
ANA = unit(1)


class Scene:
    """Camera and face pipeline on one simulated clock. `who(t)` says what the frame taken at t shows."""
    ok, generation = True, 1

    def __init__(self, clock, who, misses=0):
        self.clock, self.who, self.misses = clock, who, misses  # misses: looks at Ana that find no face at first
        self.image, self.taken_at, self.reads, self.looks = SCENE, [], 0, []
        self.model_version = constants()["face"]["modelVersion"]

    def read(self):
        self.clock.sleep(FRAME_S)
        self.reads += 1
        self.shown = self.who(self.clock())
        return Frame(self.image, self.clock(), int(self.clock() * 1000), 1)

    def close(self):
        pass

    def analyze(self, bgr):
        self.looks.append((self.clock(), self.shown))
        self.clock.sleep(LOOK_S)
        box = (1.0, 1.0, 9.0, 9.0)
        missed = self.shown == "ana" and self.misses > 0
        self.misses -= missed
        if self.shown == "nobody" or missed:
            return SimpleNamespace(issue="no_face", detection=None, embedding=None)
        if self.shown in ("face_too_small", "multiple_faces"):
            return SimpleNamespace(issue=self.shown, detection=box, embedding=None)
        return SimpleNamespace(issue=None, detection=box, embedding=ANA if self.shown == "ana" else unit(99))


def make(tmp_path, fake, who, misses=0):
    (tmp_path / "credential").write_text(TOKEN)
    fake.workers = {"w1": worker("w1", "Ana Ruiz", ANA), "w2": worker("w2", "Bo Chen", unit(2))}
    clock = Clock()
    scene = Scene(clock, who, misses)
    k = Kiosk(Config(server_url=fake.url, credential_file=str(tmp_path / "credential"), data_dir=str(tmp_path / "data"),
                     face="fwg_kiosk.fake_face:kit", assume_ntp_synced=True), camera=scene, clock=clock)
    k.load_kit()
    k.kit.pipeline = scene
    assert k.sync.cycle()
    return k, scene, clock


def run(k, clock, seconds):
    end = clock() + seconds
    while clock() < end:
        k.step_once()


def until(k, clock, done, limit=10.0):
    end = clock() + limit
    while not done():
        k.step_once()
        assert clock() < end, "the kiosk never got there"


def test_an_empty_doorway_is_analysed_twice_a_second_and_every_frame_is_still_read(tmp_path, fake):
    k, scene, clock = make(tmp_path, fake, lambda t: "nobody")
    start = clock()
    for _ in range(600):
        k.step_once()
        assert k.latest.ts_mono == pytest.approx(clock(), abs=LOOK_S + 1e-6)  # the preview has the newest frame
    times = [t for t, _ in scene.looks]
    # Numbers from CONTRACT 8, not the constants: a changed interval has to fail here.
    assert len(times) == pytest.approx((clock() - start) * 2, rel=0.1)
    assert scene.reads == 600 and len(times) < 100
    assert 0.5 - 1e-6 <= min(np.diff(times)) and max(np.diff(times)) <= 0.5 + FRAME_S + 1e-6
    assert k.state.mode == S.IDLE and k.display()["title"] == "Look at the camera"


def arrive(tmp_path, fake, at, idle_s, monkeypatch, misses=0):
    """Seconds from Ana stepping in front of the camera to her punch, and what was recorded."""
    monkeypatch.setattr(app, "IDLE_SCAN_S", idle_s)
    k, scene, clock = make(tmp_path, fake, lambda t: "ana" if t >= at else "nobody", misses)
    until(k, clock, lambda: k.state.mode == S.RECORDED, limit=20.0)
    seen = [t for t, who in scene.looks if who == "ana"]
    [attempt] = k.store.pending("outbox_attempts", 10)
    [punch] = k.store.pending("outbox_punches", 10)
    k.store.db.close()
    fields = ("workerId", "type", "score", "margin", "source")
    return clock() - at, seen, {f: punch[f] for f in fields}, attempt["decision"]


@pytest.mark.parametrize("offset", [0.0, 0.05, 0.11, 0.2, 0.35, 0.45, 0.52])
def test_someone_seen_at_the_first_look_waits_at_most_one_idle_interval_longer(tmp_path, fake, monkeypatch, offset):
    at = Clock()() + 10 + offset
    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    before, _, old, old_decision = arrive(tmp_path / "a", fake, at, 0.0, monkeypatch)
    after, seen, new, decision = arrive(tmp_path / "b", fake, at, IDLE_SCAN_S, monkeypatch)
    assert after - before <= IDLE_SCAN_S + 1e-6
    # The same match from exactly three consecutive looks, one per frame: only the first can wait.
    assert (new, decision) == (old, old_decision) and decision == "accepted" and new["workerId"] == "w1"
    assert len(seen) == constants()["recognition"]["consecutiveFrames"]
    assert max(np.diff(seen)) <= LOOK_S + FRAME_S + 1e-6


@pytest.mark.parametrize("misses", [1, 2, 4])
def test_each_look_that_misses_the_face_costs_up_to_one_more_idle_interval(tmp_path, fake, monkeypatch, misses):
    at = Clock()() + 10.2
    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    before, *_ = arrive(tmp_path / "a", fake, at, 0.0, monkeypatch, misses)
    after, seen, _, decision = arrive(tmp_path / "b", fake, at, IDLE_SCAN_S, monkeypatch, misses)
    assert after - before <= (1 + misses) * IDLE_SCAN_S + 1e-6
    assert min(np.diff(seen[:misses + 1])) >= IDLE_SCAN_S - 1e-6  # still idle until the first look that finds the face
    assert max(np.diff(seen[misses:])) <= LOOK_S + FRAME_S + 1e-6 and decision == "accepted"


@pytest.mark.parametrize("who", ["face_too_small", "multiple_faces", "stranger"])
def test_any_face_brings_back_every_frame_scanning(tmp_path, fake, who):
    k, scene, clock = make(tmp_path, fake, lambda t: who)
    k.step_once()
    looks = len(scene.looks)
    for _ in range(2):  # a stranger is refused at the third look; that screen does not scan
        k.step_once()
    assert len(scene.looks) == looks + 2


def test_a_face_lost_for_a_moment_does_not_slow_scanning_down(tmp_path, fake):
    k, scene, clock = make(tmp_path, fake, lambda t: "face_too_small" if t < 1005 else "nobody")
    run(k, clock, 5 + 3 - 0.5)  # 3 s: CONTRACT 8, not the constant, so a changed hold has to fail here
    late = [t for t, _ in scene.looks if t >= 1005]
    assert max(np.diff(late)) <= LOOK_S + FRAME_S + 1e-6
    run(k, clock, 5)
    idle = [t for t, _ in scene.looks if t >= 1005 + 3 + LOOK_S]
    assert min(np.diff(idle)) >= IDLE_SCAN_S - 1e-6


def test_scanning_resumes_at_once_after_a_result_screen(tmp_path, fake):
    k, scene, clock = make(tmp_path, fake, lambda t: "stranger" if t < 1001 else "nobody")
    until(k, clock, lambda: k.state.mode == S.REJECTED)
    until(k, clock, lambda: k.state.mode != S.REJECTED)
    ended = clock()
    k.step_once()
    assert scene.looks[-1][0] <= ended + FRAME_S + 1e-6


def test_a_camera_stall_in_the_middle_of_a_scan_does_not_delay_the_next_look(tmp_path, fake):
    k, scene, clock = make(tmp_path, fake, lambda t: "ana")
    until(k, clock, lambda: k.state.mode == S.TRACKING)
    clock.sleep(IDLE_AFTER_S + 1)  # longer than the hold, shorter than the 5 s freshness limit
    looks = len(scene.looks)
    k.step_once()
    assert len(scene.looks) == looks + 1
    assert k.state.mode == S.TRACKING  # the 2 s gap started a new streak: one frame after a stall never punches
    assert k.store.counts()["queuedPunches"] == 0


def test_a_covered_camera_is_noticed_from_frames_that_are_not_analysed(tmp_path, fake):
    k, scene, clock = make(tmp_path, fake, lambda t: "nobody")
    run(k, clock, 5)
    k.step_once()
    until(k, clock, lambda: scene.looks[-1][0] <= clock() - 0.2)  # a frame between two looks
    scene.image, looks = np.zeros_like(SCENE), len(scene.looks)
    k.step_once()
    assert len(scene.looks) == looks and k.blank_since == clock()
    run(k, clock, BLANK_S)
    k.step_once()
    assert not k.camera_ok() and "camera_error" in k.degraded() and k.state.mode == S.DEGRADED


def test_idle_history_does_not_make_every_frame_slower(store):
    """counts() runs once per frame, now at the camera's full rate: it must not read the 30-day history."""
    for table in ("outbox_punches", "outbox_attempts"):
        plan = " ".join(r["detail"] for r in store.q(f"EXPLAIN QUERY PLAN SELECT count(*) AS n FROM {table} WHERE status=?", "pending"))
        assert "SEARCH" in plan and "by_status" in plan, plan


def test_an_older_database_gains_the_status_indexes(tmp_path):
    from fwg_kiosk.store import Store
    s = Store(tmp_path / "k.db")
    s.db.execute("DROP INDEX punches_by_status")
    s.db.execute("DROP INDEX attempts_by_status")
    s.db.close()
    names = {r["name"] for r in Store(tmp_path / "k.db").q("SELECT name FROM sqlite_master WHERE type='index'")}
    assert {"punches_by_status", "attempts_by_status"} <= names
