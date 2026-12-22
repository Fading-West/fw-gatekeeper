"""CONTRACT 8 state table, row by row. `step` is pure: no I/O, no clock."""

from dataclasses import replace

from fwg_kiosk import state as S
from fwg_kiosk.config import constants

R = constants()["recognition"]
ACCEPT = S.Match("w1", 0.7, 0.2, 0.5, "accepted", False)
APPROVED = replace(ACCEPT, approved=True)
UNKNOWN = S.Match(None, 0.1, 0.05, 0.05, "rejected_unknown", False)


def frame(m, now=10.0, ts=None, gen=0, liveness="not_checked"):
    return S.FaceFrame(now, now if ts is None else ts, gen, m, liveness)


def kinds(effects):
    return [type(e).__name__ for e in effects]


def test_idle_face_no_issue_starts_tracking():
    s, fx = S.step(S.State(), frame(ACCEPT))
    assert s.mode == S.TRACKING and fx == []


def test_hint_from_idle_and_tracking():
    for start in (S.State(), S.State(mode=S.TRACKING, last=ACCEPT)):
        s, fx = S.step(start, S.Hint(10, 10, 0, "face_too_small"))
        assert (s.mode, s.title) == (S.IDLE, "Step closer")
        assert kinds(fx) == ["ResetMatcher"]
    s, _ = S.step(S.State(), S.Hint(10, 10, 0, "multiple_faces"))
    assert s.title == "One person at a time"


def test_approved_records_punch_then_welcome():
    s, fx = S.step(S.State(mode=S.TRACKING), frame(APPROVED))
    assert s.mode == S.RECORDING
    assert kinds(fx) == ["RecordPunch", "ResetMatcher"] and fx[0].match == APPROVED
    # the success screen appears only after the write reports back (punch persisted first)
    s, _ = S.step(s, S.PunchDone(10.1, "created", "Ana Ruiz", "in", "7:02 AM"))
    assert s.mode == S.RECORDED and s.title == "Welcome, Ana — clocked in 7:02 AM"
    assert s.until == 10.1 + R["displaySuccessSeconds"]
    s, _ = S.step(s, S.Tick(10.1 + R["displaySuccessSeconds"]))
    assert s.mode == S.IDLE


def test_clock_out_says_goodbye():
    s, _ = S.step(S.State(mode=S.TRACKING), frame(APPROVED))
    s, _ = S.step(s, S.PunchDone(10.1, "created", "Ana Ruiz", "out", "4:01 PM"))
    assert s.mode == S.RECORDED and s.title == "Goodbye, Ana — clocked out 4:01 PM"


def test_approved_but_debounced_shows_already_recorded():
    s, _ = S.step(S.State(mode=S.TRACKING), frame(APPROVED))
    s, fx = S.step(s, S.PunchDone(10.1, "debounced", "Ana Ruiz", None, "6:59 AM"))
    assert s.mode == S.RECORDED and s.title == "Already recorded at 6:59 AM" and fx == []


def test_write_discarded_on_template_change_returns_to_idle():
    s, _ = S.step(S.State(mode=S.TRACKING), frame(APPROVED))
    s, fx = S.step(s, S.PunchDone(10.1, "discarded"))
    assert s.mode == S.IDLE and kinds(fx) == ["ResetMatcher"]


def test_three_rejected_frames_reject_with_attempt():
    s = S.State()
    for i in range(R["unknownStreakFrames"] - 1):
        s, fx = S.step(s, frame(UNKNOWN, now=10 + i * 0.1))
        assert s.mode == S.TRACKING and fx == []
    s, fx = S.step(s, frame(UNKNOWN, now=11))
    assert s.mode == S.REJECTED and s.title == "Not recognized — see a supervisor"
    assert kinds(fx) == ["WriteAttempt", "ResetMatcher"] and fx[0].decision == "rejected_unknown"
    s, _ = S.step(s, S.Tick(11 + R["displayFailureSeconds"] - 0.01))
    assert s.mode == S.REJECTED
    s, _ = S.step(s, S.Tick(11 + R["displayFailureSeconds"]))
    assert s.mode == S.IDLE


def test_passing_frame_resets_reject_streak():
    s = S.State()
    s, _ = S.step(s, frame(UNKNOWN))
    s, _ = S.step(s, frame(UNKNOWN))
    s, _ = S.step(s, frame(ACCEPT))
    s, _ = S.step(s, frame(UNKNOWN))
    assert s.mode == S.TRACKING and s.streak == 1


def test_approved_with_failed_liveness_rejects_without_punch():
    s, fx = S.step(S.State(mode=S.TRACKING), frame(APPROVED, liveness="failed"))
    assert s.mode == S.REJECTED
    assert kinds(fx) == ["WriteAttempt", "ResetMatcher"]
    assert fx[0].decision == "rejected_liveness" and fx[0].liveness == "failed"


def test_approved_with_passed_liveness_records():
    s, fx = S.step(S.State(mode=S.TRACKING), frame(APPROVED, liveness="passed"))
    assert s.mode == S.RECORDING and fx[0].liveness == "passed"


def test_stale_result_dropped():
    s, fx = S.step(S.State(mode=S.TRACKING), frame(APPROVED, now=20, ts=20 - R["scanMaxAgeSeconds"] - 0.01))
    assert s.mode == S.IDLE and kinds(fx) == ["ResetMatcher"]


def test_camera_generation_change_dropped():
    s, fx = S.step(S.State(mode=S.TRACKING, generation=1), frame(APPROVED, gen=2))
    assert s.mode == S.IDLE and s.generation == 2 and "RecordPunch" not in kinds(fx)
    s, fx = S.step(s, frame(APPROVED, gen=2))  # the new generation's own frames count
    assert s.mode == S.RECORDING


def test_tracking_goes_stale_on_tick():
    s = S.State(mode=S.TRACKING, last_frame_ts=10)
    assert S.step(s, S.Tick(10 + R["scanMaxAgeSeconds"]))[0].mode == S.TRACKING
    assert S.step(s, S.Tick(10.01 + R["scanMaxAgeSeconds"]))[0].mode == S.IDLE


def test_lost_face_ends_encounter_with_attempt_unless_progressing():
    s, fx = S.step(S.State(mode=S.TRACKING, last=UNKNOWN), S.NoFace(10, 10, 0))
    assert s.mode == S.IDLE and kinds(fx) == ["WriteAttempt", "ResetMatcher"]
    s, fx = S.step(S.State(mode=S.TRACKING, last=ACCEPT), S.NoFace(10, 10, 0))
    assert kinds(fx) == ["ResetMatcher"]
    assert S.step(S.State(), S.NoFace(10, 10, 0))[1] == []


def test_degraded_on_failure_and_recovers():
    for reason in ("camera_error", "model_error", "no_roster", "model_version_mismatch"):
        s, fx = S.step(S.State(mode=S.TRACKING), S.Health(1, (reason,)))
        assert s.mode == S.DEGRADED and s.title == "Scanner unavailable — see a supervisor"
        assert S.step(s, frame(APPROVED)) == (s, [])  # scanning stops
        s, _ = S.step(s, S.Health(2, ()))
        assert s.mode == S.IDLE


def test_degraded_waits_for_timed_screen():
    s = S.State(mode=S.RECORDED, until=12)
    s, _ = S.step(s, S.Health(10, ("camera_error",)))
    assert s.mode == S.RECORDED
    assert S.step(s, S.Tick(12))[0].mode == S.DEGRADED


def test_pin_enters_supervisor_from_idle_and_degraded_and_times_out():
    for start in (S.State(), S.State(mode=S.DEGRADED, degraded=("camera_error",))):
        s, fx = S.step(start, S.PinOk(10, "m1", "Dana Lee"))
        assert s.mode == S.SUPERVISOR and s.supervisor == ("m1", "Dana Lee")
        s, _ = S.step(s, S.Activity(50))
        assert S.step(s, S.Tick(50 + S.SUPERVISOR_IDLE_S - 1))[0].mode == S.SUPERVISOR
        after, _ = S.step(s, S.Tick(50 + S.SUPERVISOR_IDLE_S))
        assert after.mode == (S.DEGRADED if start.degraded else S.IDLE) and after.supervisor is None


def test_supervisor_ignores_frames_and_health_until_exit():
    s, _ = S.step(S.State(), S.PinOk(10, "m1", "Dana Lee"))
    assert S.step(s, frame(APPROVED)) == (s, [])
    s, _ = S.step(s, S.Health(11, ("camera_error",)))
    assert s.mode == S.SUPERVISOR
    s, _ = S.step(s, S.Exit(12))
    assert s.mode == S.DEGRADED


def test_pin_ignored_while_recording():
    s = S.State(mode=S.RECORDING)
    assert S.step(s, S.PinOk(1, "m1", "x")) == (s, [])


def test_screen_kinds_are_plain_language():
    assert S.screen(S.State())["title"] == "Look at the camera"
    assert S.screen(S.State(mode=S.DEGRADED, title=S.UNAVAILABLE))["kind"] == "unavailable"


def test_frames_building_the_match_streak_are_not_rejections():
    # fwg_face labels a frame that matched alone but has not yet reached the consecutive-frame
    # count "near_miss" with passed=True. Those frames must not push the encounter toward rejection.
    building = S.Match("w1", 0.7, 0.2, 0.5, "near_miss", False, passed=True)
    s = S.State()
    s, _ = S.step(s, frame(UNKNOWN))
    for i in range(R["unknownStreakFrames"]):
        s, fx = S.step(s, frame(building, now=10 + i * 0.1))
        assert s.mode == S.TRACKING and fx == [] and s.streak == 0


def test_lost_face_while_building_the_match_streak_writes_no_attempt():
    building = S.Match("w1", 0.7, 0.2, 0.5, "near_miss", False, passed=True)
    s, fx = S.step(S.State(mode=S.TRACKING, last=building), S.NoFace(10, 10, 0))
    assert s.mode == S.IDLE and kinds(fx) == ["ResetMatcher"]
