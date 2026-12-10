"""Port of v1 pi-kiosk/test_matching.py and test_recognition_margin_flow.py (R-MATCH-01..05).

v2 difference (R-MATCH-03): v1 approved on the first passing frame; v2 approves only after
`consecutiveFrames` passing frames. v1 "accepted" assertions map to `passed` here, plus explicit
tests of the streak requirement.
"""
import math

import numpy as np
import pytest

from conftest import C
from fwg_face import FreshFaceMatcher
from fwg_face.matcher import has_margin

R = C["recognition"]
ALEX, BLAIR = np.array([1.0, 0, 0]), np.array([0, 1.0, 0])


@pytest.fixture
def m():
    matcher = FreshFaceMatcher(R["matchThreshold"], R["minMargin"])
    matcher.set_roster({"alex": ALEX, "blair": BLAIR})
    return matcher


def unit(top, second):
    return np.array([top, second, math.sqrt(1 - top**2 - second**2)])


def test_defaults_come_from_constants(m):
    assert (m.window, m.max_gap, m.near_miss) == (R["consecutiveFrames"], R["maxFrameGapSeconds"], R["nearMissMargin"])


def test_handoff_without_empty_frame_matches_new_person_not_old_average(m):
    m.match(ALEX, 1.0)
    m.match(ALEX, 1.1)
    r = m.match(BLAIR, 1.2)
    assert r.passed and not r.approved and r.worker_id == "blair"
    assert r.best == pytest.approx(1.0) and len(m) == 1 and r.streak == 1


def test_unknown_current_face_cannot_borrow_previous_workers_strong_scores(m):
    m.match(ALEX, 1.0)
    m.match(ALEX, 1.1)
    r = m.match(np.array([0.2, 0.1, 0.97]), 1.2)
    assert not r.passed and not r.approved and r.decision == "rejected_unknown" and len(m) == 0


def test_consecutive_same_person_frames_smooth_noise_and_approve_on_the_third(m):
    r1 = m.match(np.array([1.0, 0.2, 0]), 1.0)
    r2 = m.match(np.array([1.0, -0.2, 0]), 1.1)
    assert r2.passed and not r2.approved and r2.best == pytest.approx(1.0) and len(m) == 2
    assert r1.decision == r2.decision == "near_miss"  # passing but not yet approved
    r3 = m.match(np.array([1.0, 0.1, 0]), 1.2)
    assert r3.approved and r3.decision == "accepted" and r3.worker_id == "alex"


def test_approval_slides_over_the_last_frames(m):
    for i in range(R["consecutiveFrames"]):
        r = m.match(ALEX, 1.0 + i / 10)
    assert r.approved
    assert m.match(ALEX, 2.0).approved
    assert len(m) == R["consecutiveFrames"]


def test_equal_candidates_are_ambiguous(m):
    r = m.match(np.array([1.0, 1.0, 0]), 1.0)
    assert not r.passed and r.decision == "rejected_ambiguous" and len(m) == 0


def test_reported_near_tie_cannot_borrow_accepted_history(m):
    m.match(ALEX, 1.0)
    r = m.match(unit(0.7078, 0.7064), 1.1)
    assert r.best == pytest.approx(0.7078) and r.second == pytest.approx(0.7064)
    assert r.margin == pytest.approx(0.7078 - 0.7064)
    assert not r.passed and r.decision == "rejected_ambiguous" and r.worker_id == "alex" and len(m) == 0
    assert m.match(ALEX, 1.2).passed and len(m) == 1


@pytest.mark.parametrize("top,expected", [(0.58, False), (0.579999, False), (0.5800000001, True), (0.580001, True)])
def test_exact_margin_and_just_below_are_rejected_but_above_passes(top, expected):
    m = FreshFaceMatcher(R["matchThreshold"], R["minMargin"])
    m.set_roster({"alex": np.array([top, math.sqrt(1 - top**2), 0]), "blair": np.array([0.5, 0, math.sqrt(0.75)])})
    assert m.match(ALEX, 1.0).passed is expected


@pytest.mark.parametrize("gap,expected", [
    (math.nextafter(0.08, 0), False), (0.08, False), (math.nextafter(0.08, math.inf), True), (0.0800000001, True)])
def test_margin_boundary_has_no_roundoff_allowance(gap, expected):
    assert has_margin(gap, 0.0, R["minMargin"]) is expected


@pytest.mark.parametrize("top,expected,decision", [(0.46, True, "near_miss"), (0.44, False, "near_miss"),
                                                   (0.36, False, "rejected_unknown")])
def test_single_worker_needs_threshold_but_no_margin(top, expected, decision):
    m = FreshFaceMatcher(R["matchThreshold"], R["minMargin"])
    m.set_roster({"alex": ALEX})
    r = m.match(np.array([top, math.sqrt(1 - top**2), 0]), 1.0)
    assert r.passed is expected and r.second is None and r.margin is None and r.decision == decision


def test_roster_refresh_clears_history(m):
    assert m.match(np.array([1.0, -0.3, 0]), 1.0).passed
    m.set_roster({"alex": ALEX, "blair": np.array([3.0, -1.0, 0])})
    # v1 averaged this frame with the pre-refresh one and found a near tie; v2 starts over instead.
    r = m.match(np.array([1.0, 0.3, 0]), 1.1)
    assert r.worker_id == "alex" and r.passed and r.streak == 1 and len(m) == 1


def test_operator_margin_override_is_used():
    m = FreshFaceMatcher(R["matchThreshold"], 0.2)
    m.set_roster({"alex": ALEX, "blair": BLAIR})
    assert not m.match(unit(0.75, 0.6), 1.0).passed


def test_roster_change_time_gap_and_out_of_order_frames_reset_history(m):
    m.match(ALEX, 1.0)
    m.match(ALEX, 1.25)
    m.set_roster({"alex": ALEX.copy(), "blair": BLAIR})
    m.match(ALEX, 1.5)
    assert len(m) == 1
    m.match(ALEX, 1.75)
    assert len(m) == 2
    m.match(ALEX, 1.75)  # same timestamp is not increasing
    assert len(m) == 1
    m.match(ALEX, 1.75 + R["maxFrameGapSeconds"])  # exactly the max gap is allowed
    assert len(m) == 2
    m.match(ALEX, 10.0)
    assert len(m) == 1
    m.match(ALEX, 9.0)
    assert len(m) == 1


def test_missing_face_and_nonfinite_model_result_clear_history(m):
    m.match(ALEX, 1.0)
    m.clear()  # no-face branch in the capture loop
    assert len(m) == 0
    m.match(ALEX, 1.1)
    with pytest.raises(ValueError):
        m.match(np.array([float("nan"), 0, 0]), 1.2)
    assert len(m) == 0
    with pytest.raises(ValueError):
        m.match(np.ones(4), 1.3)


@pytest.mark.parametrize("top,second,decision", [(0.7078, 0.7064, "rejected_ambiguous"),
                                                 (0.58, 0.5, "rejected_ambiguous"), (0.9, 0.2, "accepted")])
def test_decision_exposes_candidate_scores_and_labels(top, second, decision):
    m = FreshFaceMatcher(R["matchThreshold"], R["minMargin"])
    m.set_roster({"alex": ALEX, "blair": BLAIR})
    for i in range(R["consecutiveFrames"]):
        r = m.match(unit(top, second), 1.0 + i / 10)
    assert r.decision == decision and r.approved is (decision == "accepted") and r.worker_id == "alex"
    if decision != "accepted":  # rejected frames report raw current-frame scores
        assert (r.best, r.second, r.margin) == pytest.approx((top, second, top - second))


def test_near_miss_window_below_threshold(m):
    assert m.match(unit(R["matchThreshold"] - 0.05, 0.0), 1.0).decision == "near_miss"
    assert m.match(unit(R["matchThreshold"] - R["nearMissMargin"] - 0.01, 0.0), 1.1).decision == "rejected_unknown"


def test_empty_roster_is_unknown():
    m = FreshFaceMatcher(R["matchThreshold"], R["minMargin"])
    m.set_roster({})
    r = m.match(np.ones(512), 1.0)
    assert r.worker_id is None and r.best is None and r.decision == "rejected_unknown" and not r.approved


def test_invalid_roster_is_rejected():
    m = FreshFaceMatcher(R["matchThreshold"], R["minMargin"])
    with pytest.raises(ValueError):
        m.set_roster({"a": np.ones(3), "b": np.ones(4)})
