"""The kiosk state machine (CONTRACT 8): pure `step(state, event) -> (state, effects)`.

The caller runs the face pipeline and the matcher, turns each frame into one event, and carries out
the returned effects (write punch, write attempt, reset matcher). Times are monotonic seconds.
"""

from __future__ import annotations

from dataclasses import dataclass, replace

from .config import constants

IDLE, TRACKING, RECORDING, RECORDED, REJECTED, DEGRADED, SUPERVISOR = (
    "Idle", "Tracking", "Recording", "Recorded", "Rejected", "Degraded", "Supervisor")
SCANNING = (IDLE, TRACKING)
SUPERVISOR_IDLE_S = 60
HINTS = {"face_too_small": "Step closer", "multiple_faces": "One person at a time"}
UNAVAILABLE = "Scanner unavailable — see a supervisor"


@dataclass(frozen=True)
class Match:
    """One frame's matcher result (fwg_face.MatchResult, flattened)."""
    worker_id: str | None
    best: float | None  # None when the roster is empty
    second: float | None
    margin: float | None
    decision: str  # accepted | near_miss | rejected_ambiguous | rejected_unknown
    approved: bool
    passed: bool = False  # this frame alone matched; still building the consecutive-frame streak
    template: bytes = b""  # the candidate's roster template, read under the same lock as the match


# ---------------------------------------------------------------- events
@dataclass(frozen=True)
class FaceFrame:
    now: float
    frame_ts: float
    generation: int
    match: Match
    liveness: str = "not_checked"  # passed | failed | not_checked (only "failed" blocks)


@dataclass(frozen=True)
class Hint:
    now: float
    frame_ts: float
    generation: int
    issue: str  # face_too_small | multiple_faces


@dataclass(frozen=True)
class NoFace:
    now: float
    frame_ts: float
    generation: int


@dataclass(frozen=True)
class Tick:
    now: float


@dataclass(frozen=True)
class Health:
    now: float
    degraded: tuple[str, ...]  # scan-blocking reasons only


@dataclass(frozen=True)
class PunchDone:
    now: float
    status: str  # created | debounced | discarded | failed (the write raised)
    name: str = ""
    type: str | None = None
    time_text: str = ""


@dataclass(frozen=True)
class PinOk:
    now: float
    supervisor_id: str
    name: str


@dataclass(frozen=True)
class Activity:
    now: float


@dataclass(frozen=True)
class Exit:
    now: float


# ---------------------------------------------------------------- effects
@dataclass(frozen=True)
class RecordPunch:
    match: Match
    liveness: str


@dataclass(frozen=True)
class WriteAttempt:
    decision: str
    match: Match
    liveness: str = "not_checked"


@dataclass(frozen=True)
class ResetMatcher:
    pass


@dataclass(frozen=True)
class State:
    mode: str = IDLE
    generation: int = 0
    streak: int = 0  # consecutive rejected frames in this encounter
    last: Match | None = None
    last_frame_ts: float = 0.0
    until: float = 0.0  # end of a timed screen / supervisor idle deadline
    title: str = ""
    detail: str = ""
    degraded: tuple[str, ...] = ()
    supervisor: tuple[str, str] | None = None  # (member id, name)


def _idle(s: State, title: str = "", detail: str = "") -> State:
    if s.degraded:
        return replace(s, mode=DEGRADED, streak=0, last=None, supervisor=None,
                       title=UNAVAILABLE, detail=_degraded_detail(s.degraded))
    return replace(s, mode=IDLE, streak=0, last=None, supervisor=None, title=title, detail=detail)


def _degraded_detail(reasons: tuple[str, ...]) -> str:
    if "camera_error" in reasons:
        return "No camera picture. Check that the camera isn't covered or unplugged."
    return "Supervisors can still record punches."


def step(s: State, e) -> tuple[State, list]:
    R = constants()["recognition"]
    reset = [ResetMatcher()]

    if isinstance(e, Health):
        s = replace(s, degraded=tuple(e.degraded))
        if s.mode in (SUPERVISOR, RECORDING, RECORDED, REJECTED):
            return s, []  # applied when that screen ends
        if e.degraded or s.mode == DEGRADED:
            n = _idle(s)
            return n, (reset if n.mode != s.mode else [])
        return s, []

    if isinstance(e, (FaceFrame, Hint, NoFace)):
        if s.mode not in SCANNING:
            return s, []
        if e.generation != s.generation or e.now - e.frame_ts > R["scanMaxAgeSeconds"]:
            # R-MATCH-04 / camera reconnect: evidence from an old frame never counts.
            return _idle(replace(s, generation=e.generation)), reset
        if isinstance(e, NoFace):
            out = []
            if s.mode == TRACKING and s.last and s.last.decision != "accepted" and not s.last.passed:
                out.append(WriteAttempt(s.last.decision, s.last))  # encounter lost without a decision
            return _idle(s), out + (reset if s.mode == TRACKING else [])
        if isinstance(e, Hint):
            return _idle(s, HINTS.get(e.issue, "")), reset
        m = e.match
        if m.approved:
            if e.liveness == "failed":
                return (replace(_idle(s), mode=REJECTED, until=e.now + R["displayFailureSeconds"],
                                title="Not recognized — see a supervisor", detail=""),
                        [WriteAttempt("rejected_liveness", m, "failed"), ResetMatcher()])
            return (replace(s, mode=RECORDING, streak=0, last=m, last_frame_ts=e.frame_ts, title="", detail=""),
                    [RecordPunch(m, e.liveness), ResetMatcher()])
        if m.decision != "accepted" and not m.passed:
            streak = s.streak + 1
            if streak >= R["unknownStreakFrames"]:
                return (replace(_idle(s), mode=REJECTED, until=e.now + R["displayFailureSeconds"],
                                title="Not recognized — see a supervisor", detail=""),
                        [WriteAttempt(m.decision, m), ResetMatcher()])
            return replace(s, mode=TRACKING, streak=streak, last=m, last_frame_ts=e.frame_ts, title="", detail=""), []
        return replace(s, mode=TRACKING, streak=0, last=m, last_frame_ts=e.frame_ts, title="", detail=""), []

    if isinstance(e, PunchDone):
        if s.mode != RECORDING:
            return s, []
        until = e.now + R["displaySuccessSeconds"]
        if e.status == "created":
            greeting, verb = ("Welcome", "clocked in") if e.type == "in" else ("Goodbye", "clocked out")
            return replace(s, mode=RECORDED, until=until, last=None,
                           title=f"{greeting}, {e.name.split(' ')[0]} — {verb} {e.time_text}", detail=""), []
        if e.status == "debounced":
            return replace(s, mode=RECORDED, until=until, last=None,
                           title=f"Already recorded at {e.time_text}", detail=e.name), []
        if e.status == "failed":
            return (replace(_idle(s), mode=REJECTED, until=e.now + R["displayFailureSeconds"],
                            title="Punch not saved — see a supervisor", detail=""), reset)
        return _idle(s, "Please look at the camera again"), reset

    if isinstance(e, Tick):
        if s.mode in (RECORDED, REJECTED) and e.now >= s.until:
            return _idle(s), reset
        if s.mode == SUPERVISOR and e.now >= s.until:
            return _idle(s), reset
        if s.mode == TRACKING and e.now - s.last_frame_ts > R["scanMaxAgeSeconds"]:
            return _idle(s), reset
        return s, []

    if isinstance(e, PinOk):
        if s.mode == RECORDING:
            return s, []
        return (replace(s, mode=SUPERVISOR, supervisor=(e.supervisor_id, e.name), streak=0, last=None,
                        until=e.now + SUPERVISOR_IDLE_S, title=f"Supervisor: {e.name}", detail=""), reset)

    if isinstance(e, Activity):
        return (replace(s, until=e.now + SUPERVISOR_IDLE_S), []) if s.mode == SUPERVISOR else (s, [])

    if isinstance(e, Exit):
        return (_idle(s), reset) if s.mode == SUPERVISOR else (s, [])

    raise TypeError(f"unknown event {e!r}")


def screen(s: State) -> dict:
    """Plain-language display state for the HDMI page."""
    kind = {IDLE: "ready", TRACKING: "scanning", RECORDING: "scanning", RECORDED: "welcome",
            REJECTED: "not_recognized", DEGRADED: "unavailable", SUPERVISOR: "supervisor"}[s.mode]
    title = s.title or {"ready": "Look at the camera", "scanning": "Hold still…"}.get(kind, "")
    return {"state": s.mode, "kind": kind, "title": title, "detail": s.detail,
            "supervisor": s.supervisor[1] if s.supervisor else None}
