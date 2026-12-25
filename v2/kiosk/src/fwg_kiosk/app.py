"""Wires camera -> face kit -> state machine -> SQLite outbox, plus sync thread and display server."""

from __future__ import annotations

import base64
import logging
import secrets
import shutil
import subprocess
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np

from . import __version__, sealing, state as S
from .api import Api, ApiError
from .camera import Camera, open_camera
from .config import Config, constants
from .face import FaceKit, issue_code, load_face
from .pins import PinPad
from .store import Store, wall_ms
from .sync import Sync

log = logging.getLogger("fwg_kiosk")

ENROLL_ERRORS = {
    "PIN_INVALID": "Your PIN was not accepted by the server.",
    "PIN_LOCKED": "Too many wrong PINs at this kiosk. Try again later.",
    "QUALITY_REJECTED": "The photos did not match each other well. Try again, looking straight at the camera.",
    "CONSENT_STALE": "Consent expired. Tick the consent box again.",
    "MODEL_VERSION_MISMATCH": "This kiosk needs a software update before it can enroll.",
    "EMPLOYEE_ID_TAKEN": "That employee ID is already used by someone else.",
    "STALE_TARGET": "Worker changed. Refresh the roster and confirm consent again.",
    "NETWORK": "Enrollment needs the network. Try again when the kiosk is online.",
}

MANUAL_OFF = ("Manual punches are off: this kiosk has no PIN sealing key from the server yet. "
              "Tell an admin (Kiosks page).")

# Plain words for the server's punch rejection codes (CONTRACT 6.4), for the local admin line.
REJECTED_TEXT = {
    "PIN_INVALID": "wrong PIN", "PIN_LOCKED": "PIN locked", "PIN_REQUIRED": "no PIN", "PIN_SEAL_INVALID": "PIN unreadable",
    "PIN_CHECK_UNAVAILABLE": "server can't check PINs yet", "PIN_CHECK_DEFERRED": "PIN check next upload",
    "SUPERVISOR_NOT_ALLOWED": "supervisor not allowed",
    "UNKNOWN_SUPERVISOR": "unknown supervisor", "UNKNOWN_WORKER": "unknown worker", "IMPLAUSIBLE_TIME": "impossible time",
    "KEY_CONFLICT": "duplicate", "INVALID_ROW": "invalid",
}

# How long "Tap your name" (one PIN fitting two supervisors) holds the typed PIN before it is dropped.
CHOICE_IDLE_S = 30

# The display's face box: drawn while scanning only from a detection this recent (seconds); a result screen keeps
# the box of the face it is about.
FACE_BOX_FRESH_S = 1.0
# A covered lens or closed shutter still delivers frames, but with no detail in them. A lit scene is far above this.
BLANK_STD = 3.0
BLANK_S = 60.0
# Nobody in front of the camera: look for a face this often (seconds between the starts of two analyses) instead of
# in every frame. Any face, even one too small or one of several, brings back every-frame scanning until none has
# been seen for IDLE_AFTER_S, so once a face has been seen, missing it for a moment (a turned head, a blurred frame)
# does not slow the scan down. Someone who walks up waits at most about IDLE_SCAN_S longer than they would with
# every-frame scanning if the first look finds their face, and about IDLE_SCAN_S more for each look that misses it
# before that; each wait can run over by one camera frame.
IDLE_SCAN_S = 0.5
IDLE_AFTER_S = 3.0

ENROLL_PENDING = ("Face saved. It waits for approval: another supervisor or an admin must approve it "
                  "in the dashboard before it works at the door.")


def ntp_synced() -> bool:
    if not shutil.which("timedatectl"):
        return False
    try:
        out = subprocess.run(["timedatectl", "show", "-p", "NTPSynchronized", "--value"],
                             capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.SubprocessError):
        return False
    return out.strip() == "yes"


class Kiosk:
    def __init__(self, cfg: Config, *, camera: Camera | None = None, api: Api | None = None,
                 clock=time.monotonic):
        if cfg.face == "fwg_face" and cfg.face_authorized is not True:
            raise ValueError("Recognition disabled. Confirm rights and site approval before enabling face_authorized.")
        self.cfg, self.clock = cfg, clock
        C = constants()
        Path(cfg.data_dir).mkdir(parents=True, exist_ok=True)
        self.store = Store(Path(cfg.data_dir) / "kiosk.db")
        self.settings = self.store.meta("settings") or {
            "direction": "auto", "livenessRequired": False, "timezone": C["factory"]["defaultTimezone"],
            "matchThreshold": C["recognition"]["matchThreshold"], "minMargin": C["recognition"]["minMargin"],
            "modelVersion": None, "name": "", "kioskId": None}
        self.camera = camera or open_camera(cfg.camera, cfg.camera_size)
        self.api = api or Api(cfg.server_url, lambda: cfg.credential)
        self.enrollment_lock = threading.Lock()
        self.lock = threading.RLock()  # state, matcher, templates
        self.state = S.State()
        self.kit: FaceKit | None = None
        self.matcher = None  # fwg_face.FreshFaceMatcher defines __len__ (0 between encounters): test "is None"
        self.templates: dict[str, bytes] = {}
        self.vectors: dict[str, np.ndarray] = {}
        self.pinpad = PinPad(self.store.supervisors, clock=clock)
        # {"token", "id", "name", "pin", "salt"}: the PIN lives only here, in memory, for this session (enroll
        # sends it, a manual punch seals it); `salt` identifies the verifier it was accepted against.
        self.session: dict | None = None
        # {"token", "pin", "ids", "until"}: a PIN that fit several supervisors, held (in memory, never in the
        # browser) only while the kiosk asks who it is, for CHOICE_IDLE_S at most.
        self.choice: dict | None = None
        self.latest = None  # last camera Frame (memory only)
        self.face_box: tuple[list[float], float] | None = None  # (x1,y1,x2,y2 as fractions of the frame, clock())
        self.blank_since: float | None = None  # clock() of the first of an unbroken run of frames with no detail
        self.analysed_at = self.face_at = float("-inf")  # clock() when the last analysis started / last saw a face
        self.last_scan_ms: int | None = None
        self._ntp = (0.0, False)
        self.stopping = threading.Event()
        self.sync = Sync(self.store, self.api, health=self.health, ntp_synced=self.ntp_synced,
                         on_roster=self.reload_roster, on_settings=self.apply_settings,
                         on_supervisors=self.check_session, interval=cfg.sync_interval_s)

    # ------------------------------------------------------------------ setup
    def load_kit(self) -> None:
        try:
            self.kit = load_face(self.cfg.face, self.cfg.model_dir)
        except Exception:
            log.exception("face models unavailable")
            self.kit = None
        self.reload_roster()

    def apply_settings(self, settings: dict) -> None:
        self.settings = settings
        self.reload_roster()

    def reload_roster(self) -> None:
        with self.lock:
            if not self.kit:
                return
            self.templates = self.store.templates(self.kit.pipeline.model_version)
            self.vectors = {k: np.frombuffer(v, dtype="<f4") for k, v in self.templates.items()}
            self.matcher = self.kit.make_matcher(self.settings["matchThreshold"], self.settings["minMargin"])
            self.matcher.set_roster(self.vectors)

    def ntp_synced(self) -> bool:
        if self.cfg.assume_ntp_synced:
            return True
        checked, value = self._ntp
        if checked == 0 or self.clock() - checked > 60:
            self._ntp = (self.clock(), ntp_synced())
        return self._ntp[1]

    # ------------------------------------------------------------------ health
    def watch_picture(self, frame) -> None:
        """Every 8th pixel of the green channel: cheap on the Pi, and enough to tell a scene from nothing."""
        if frame is None or frame.bgr[::8, ::8, 1].std() >= BLANK_STD:
            self.blank_since = None
        elif self.blank_since is None:
            self.blank_since = self.clock()

    def camera_ok(self) -> bool:
        """The camera works and shows something. Reported as the camera fault every server version already knows."""
        blank = self.blank_since is not None and self.clock() - self.blank_since >= BLANK_S
        return bool(self.camera.ok) and not blank

    def degraded(self) -> list[str]:
        r = []
        if not self.camera_ok():
            r.append("camera_error")
        if not self.kit:
            r.append("model_error")
        if not self.templates:
            r.append("no_roster")
        if self.kit and self.settings.get("modelVersion") not in (None, self.kit.pipeline.model_version):
            r.append("model_version_mismatch")
        if self.settings.get("livenessRequired") and not (self.kit and self.kit.liveness.available):
            r.append("liveness_required_unavailable")
        if not self.ntp_synced():
            r.append("clock_unsynced")
        if self.store.counts()["quarantinedPunches"]:
            r.append("upload_quarantine")
        return r

    def health(self) -> dict:
        return {"cameraOk": self.camera_ok(), "modelOk": self.kit is not None,
                "livenessAvailable": bool(self.kit and self.kit.liveness.available),
                "rosterSize": len(self.templates), **self.store.counts(), "rejectedPunches": self.store.rejected_groups(),
                "lastScanAt": self.last_scan_ms,
                "degraded": self.degraded(), "softwareVersion": __version__,
                "modelVersion": self.kit.pipeline.model_version if self.kit else constants()["face"]["modelVersion"]}

    def healthz(self) -> dict:
        # The device only, not the picture: the updater rolls back on this, and a covered lens is not a bad release.
        return {"ok": bool(self.camera.ok and self.kit), "version": __version__, "state": self.state.mode}

    # ------------------------------------------------------------------ state machine
    def dispatch(self, event) -> None:
        with self.lock:
            queue = [event]
            while queue:
                self.state, effects = S.step(self.state, queue.pop(0))
                for fx in effects:
                    queue.extend(self._run(fx))
            if self.state.mode != S.SUPERVISOR:
                self.session = None  # the PIN never outlives supervisor mode

    def _run(self, fx) -> list:
        if isinstance(fx, S.ResetMatcher):
            if self.matcher is not None:
                self.matcher.set_roster(self.vectors)
            return []
        if isinstance(fx, S.WriteAttempt):
            self.store.add_attempt(self._attempt(fx.decision, fx.match, fx.liveness))
            return []
        if isinstance(fx, S.RecordPunch):
            m, at = fx.match, self.latest.wall_ms
            try:
                out = self.store.record_face_punch(
                    worker_id=m.worker_id, template=m.template,
                    direction=self.settings["direction"], occurred_at=at,
                    punch={"score": m.best, "margin": m.margin, "liveness": fx.liveness,
                           "clockSynced": self.ntp_synced(), "modelVersion": self.kit.pipeline.model_version},
                    attempt=self._attempt("accepted", m, fx.liveness, at))
            except Exception:
                log.exception("punch write failed")
                return [S.PunchDone(self.clock(), "failed")]
            if out.status == "created":
                self.sync.wake()
            return [S.PunchDone(self.clock(), out.status, out.name, out.type,
                                self.time_text(out.occurred_at) if out.occurred_at else "")]
        raise TypeError(fx)

    def _attempt(self, decision: str, m: S.Match, liveness: str, at: int | None = None) -> dict:
        return {"occurredAt": at or self.latest.wall_ms, "decision": decision, "candidateWorkerId": m.worker_id,
                "bestScore": m.best, "secondScore": m.second, "margin": m.margin,
                "threshold": self.settings["matchThreshold"], "minMargin": self.settings["minMargin"],
                "modelVersion": self.kit.pipeline.model_version,
                "liveness": liveness if liveness in ("passed", "failed") else "not_checked"}

    def time_text(self, ms: int) -> str:
        t = datetime.fromtimestamp(ms / 1000, ZoneInfo(self.settings["timezone"]))
        return f"{t.hour % 12 or 12}:{t.minute:02d} {'AM' if t.hour < 12 else 'PM'}"

    def step_once(self) -> None:
        """Read one frame, analyse it if the kiosk is scanning and due to look, advance the state machine.

        Every frame is read even when it is not analysed: the preview, the covered-camera check and the freshness
        limit need the newest picture, and an unread camera queues old ones.
        """
        self.expire_choice()
        frame = self.camera.read()
        self.watch_picture(frame)
        blocking = set(constants()["kioskHealth"]["scanBlockingReasons"])
        self.dispatch(S.Health(self.clock(), tuple(r for r in self.degraded() if r in blocking)))
        if frame is not None:
            self.latest = frame
            if self.state.mode in S.SCANNING and self.kit and self.matcher is not None and self.scan_due():
                self.dispatch(self._analyse(frame))
        self.dispatch(S.Tick(self.clock()))
        if frame is None:
            self.latest = None
            time.sleep(0.2)

    def scan_due(self) -> bool:
        """Every frame while someone is there; once per IDLE_SCAN_S while nobody is."""
        now = self.clock()
        return now - self.face_at < IDLE_AFTER_S or now - self.analysed_at >= IDLE_SCAN_S

    def _analyse(self, frame):
        self.analysed_at = self.clock()
        a = self.kit.pipeline.analyze(frame.bgr)
        self.face_box = _face_box(getattr(a, "detection", None), frame.bgr.shape, self.clock())
        issue = issue_code(a.issue)
        if issue == "no_face":
            return S.NoFace(self.clock(), frame.ts_mono, frame.generation)
        self.face_at, self.last_scan_ms = self.clock(), frame.wall_ms
        if issue:
            return S.Hint(self.clock(), frame.ts_mono, frame.generation, issue)
        with self.lock:
            r = self.matcher.match(a.embedding, frame.ts_mono)
            template = self.templates.get(r.worker_id, b"")  # same roster as the match (write-time re-check)
        live = "not_checked"
        if r.approved and self.settings.get("livenessRequired") and self.kit.liveness.available:
            live = "passed" if self.kit.liveness.check(frame.bgr, a.detection).live else "failed"
        m = S.Match(r.worker_id, _f(r.best), _f(r.second), _f(r.margin), r.decision, bool(r.approved),
                    bool(getattr(r, "passed", False)), template)
        return S.FaceFrame(self.clock(), frame.ts_mono, frame.generation, m, live)

    # ------------------------------------------------------------------ supervisor mode
    def expire_choice(self) -> None:
        with self.lock:
            if self.choice and self.clock() >= self.choice["until"]:
                self.choice = None

    def choose(self, token: str | None, member_id: str | None) -> dict:
        """The answer to "Tap your name": one try with the held PIN, before it expires."""
        with self.lock:
            c, self.choice = self.choice, None
        if (not c or not isinstance(token, str) or not secrets.compare_digest(token, c["token"])
                or self.clock() >= c["until"] or member_id not in c["ids"]):
            return {"ok": False, "message": "Enter your PIN again."}
        return self.pin(c["pin"], member_id)

    def pin(self, pin: str, member_id: str | None = None) -> dict:
        with self.lock:
            self.choice = None  # a new PIN replaces any held one
        found, locked = self.pinpad.check(pin, member_id)
        if not found:
            if locked:
                return {"ok": False, "message": f"PIN pad locked. Try again in {locked} seconds.",
                        "retryAfter": locked}
            return {"ok": False, "message": "PIN not recognized."}
        if len(found) > 1:
            # The lossy verifier can fit more than one supervisor: ask who it is (the server checks the real PIN).
            # The browser gets a one-use token, not the PIN.
            with self.lock:
                self.choice = {"token": secrets.token_urlsafe(16), "pin": pin, "ids": {s["member_id"] for s in found},
                               "until": self.clock() + CHOICE_IDLE_S}
                token = self.choice["token"]
            return {"ok": False, "message": "Tap your name.", "choice": token, "choiceSeconds": CHOICE_IDLE_S,
                    "choose": [{"id": s["member_id"], "name": s["name"]} for s in sorted(found, key=lambda s: s["name"])]}
        sup = found[0]
        with self.lock:
            # The PBKDF2 check ran outside the lock; a sync may have dropped or re-keyed this supervisor since.
            if not any(c["member_id"] == sup["member_id"] and c["salt"] == sup["salt"] for c in self.store.supervisors()):
                return {"ok": False, "message": "PIN not recognized."}
            self.dispatch(S.PinOk(self.clock(), sup["member_id"], sup["name"]))
            if self.state.mode != S.SUPERVISOR:
                return {"ok": False, "message": "Busy, try again."}
            self.session = {"token": secrets.token_urlsafe(24), "id": sup["member_id"], "name": sup["name"],
                            "pin": pin, "salt": sup["salt"]}
            return {"ok": True, "token": self.session["token"], "name": sup["name"]}

    def supervisor(self, token: str | None) -> dict | None:
        with self.lock:
            now = self.clock()
            # Frame ticks may be stalled by camera/model work. Authorization
            # must expire before an incoming request can renew idle activity.
            if self.state.mode == S.SUPERVISOR and now >= self.state.until:
                self.dispatch(S.Tick(now))
            s = self.session
            if self.state.mode != S.SUPERVISOR or not s or not token \
                    or not secrets.compare_digest(token, s["token"]):
                return None
            self.dispatch(S.Activity(now))
            return s

    def check_session(self) -> None:
        """A new supervisor list without this session's supervisor or PIN ends the session (queued punches stay)."""
        with self.lock:
            s = self.session
            if s and not any(x["member_id"] == s["id"] and x["salt"] == s["salt"] for x in self.store.supervisors()):
                self.exit_supervisor()

    def exit_supervisor(self) -> None:
        with self.lock:
            self.session = None
            self.dispatch(S.Exit(self.clock()))

    def manual_punches_on(self) -> bool:
        """Fail closed: without a usable server key (or before the first sync) a manual punch can't be proven."""
        return bool(self.settings.get("kioskId")) and sealing.public_key(self.store.sealing_key()) is not None

    def manual_punch(self, sup: dict, worker_id: str, type: str | None) -> dict:
        key, kiosk_id = self.store.sealing_key(), self.settings.get("kioskId")
        if not kiosk_id or sealing.public_key(key) is None:
            return {"ok": False, "message": MANUAL_OFF}

        def seal(row: dict) -> dict:
            bind = sealing.binding(kiosk_id=kiosk_id, key=row["key"], worker_id=row["workerId"], type=row["type"],
                                   occurred_at=row["occurredAt"], supervisor_id=row["supervisorId"],
                                   clock_synced=row["clockSynced"])
            return sealing.seal(key, sup["pin"], bind)

        try:
            out = self.store.record_manual_punch(
                worker_id=worker_id, supervisor_id=sup["id"], direction=self.settings["direction"],
                type=type if type in ("in", "out") else None, occurred_at=wall_ms(),
                clock_synced=self.ntp_synced(), seal=seal)
        except Exception:
            log.exception("manual punch write failed")
            return {"ok": False, "message": "Punch not saved. Try again."}
        if out.status != "created":
            return {"ok": False, "message": "That worker is not on this kiosk's list."}
        self.sync.wake()
        verb = "Clocked in" if out.type == "in" else "Clocked out"
        return {"ok": True, "message": f"{verb} {out.name} at {self.time_text(out.occurred_at)}."}

    def enrollment(self, sup: dict, body: dict, *, recover: bool = False) -> dict:
        """Serialize capture and recovery. Never store a PIN or scan for delivery retries."""
        if not self.enrollment_lock.acquire(blocking=False):
            return {"ok": False, "message": "An enrollment is already in progress."}
        try:
            outstanding = self.store.meta("enrollment_request")
            if outstanding:
                if outstanding["supervisorId"] != sup["id"] or outstanding["kioskId"] != self.settings["kioskId"]:
                    return {"ok": False, "message": "The submitting supervisor must reconcile the last request on the original kiosk."}
                if not recover:
                    return {"ok": False, "message": "Check the previous enrollment before starting another."}
                if outstanding.get("pendingId") and body.get("ack") == outstanding["pendingId"]:
                    self.store.set_meta("enrollment_request", None)
                    return {"ok": True, "message": "Reference acknowledged. Check the dashboard for the decision."}
                return self._send_enrollment(sup, outstanding, {"recover": True})
            if recover:
                return {"ok": False, "message": "No enrollment is awaiting confirmation on this kiosk."}
            worker, age = body.get("worker"), body.get("consentAgeMs")
            if (not self.settings.get("kioskId") or not isinstance(worker, dict)
                    or type(age) is not int or not 0 <= age <= constants()["enrollment"]["consentMaxAgeMs"]):
                return {"ok": False, "message": "Refresh the roster and confirm consent first."}
            if set(worker) == {"id", "sequence"}:
                if type(worker["sequence"]) is not int or not any(
                    row["worker_id"] == worker["id"] and row["sequence"] == worker["sequence"] and row["active"]
                    for row in self.store.workers()
                ):
                    return {"ok": False, "message": "Worker changed. Refresh the roster and confirm consent again."}
            elif (set(worker) != {"new"} or not isinstance(worker["new"], dict)
                  or not isinstance(worker["new"].get("name"), str) or not worker["new"]["name"].strip()):
                return {"ok": False, "message": "Choose one current worker or enter a new name."}
            return self._capture_enrollment(sup, worker, age)
        finally:
            self.enrollment_lock.release()

    def _send_enrollment(self, sup: dict, request: dict, payload: dict) -> dict:
        unknown = {"ok": False, "message": "Check the previous enrollment before retrying. Verify its reference in the dashboard."}
        try:
            r = self.api.post("/enroll/revision", {
                **payload, "supervisorPin": sup["pin"], "supervisorId": sup["id"],
                "requestKey": request["requestKey"], "kioskId": request["kioskId"],
            })
        except ApiError as e:
            # Only a conclusive refusal of the original submission permits immediate recapture.
            if not payload.get("recover") and e.status in (400, 401, 403, 409, 413, 422, 429):
                self.store.set_meta("enrollment_request", None)
                return {"ok": False, "message": ENROLL_ERRORS.get(e.code, "Enrollment refused. Check the roster and kiosk version.")}
            return unknown
        if not isinstance(r, dict):
            return unknown
        if payload.get("recover") and not request.get("pendingId") and r.get("status") == "cancelled":
            self.store.set_meta("enrollment_request", None)
            return {"ok": True, "message": "The previous request did not commit and is cancelled. Confirm consent before recapture."}
        ref, status = r.get("pendingId"), r.get("status")
        if (not isinstance(ref, str) or not ref.strip() or status not in ("pending", "approved", "rejected", "expired")
                or request.get("pendingId", ref) != ref):
            return unknown
        self.store.set_meta("enrollment_request", {**request, "pendingId": ref})
        message = ENROLL_PENDING if status == "pending" else f"Enrollment is {status}."
        return {"ok": True, "pendingId": ref, "message": f"{message} Reference {ref}"}

    def _capture_enrollment(self, sup: dict, worker: dict, consent_age_ms: int) -> dict:
        """Kiosk enrollment (online only): capture good frames, send embeddings, server checks the PIN."""
        E = constants()["enrollment"]
        if not self.kit:
            return {"ok": False, "message": "The face scanner is not working."}
        embs, seen_ts, hint, deadline = [], 0.0, "", self.clock() + 15
        t0 = self.clock()
        while len(embs) < E["captureFrames"] and self.clock() < deadline:
            frame = self.latest
            if frame is None or frame.ts_mono <= seen_ts:
                time.sleep(0.05)
                continue
            seen_ts = frame.ts_mono
            a = self.kit.pipeline.analyze(frame.bgr)
            issue = issue_code(a.issue)
            if issue:
                hint = S.HINTS.get(issue, "Look straight at the camera")
                continue
            embs.append(np.asarray(a.embedding, dtype="<f4"))
            time.sleep(E["captureSpacingMs"] / 1000)
        if len(embs) < E["captureFrames"]:
            return {"ok": False, "message": hint or "Could not see a face. Try again."}
        age = int(consent_age_ms + (self.clock() - t0) * 1000)
        if age > E["consentMaxAgeMs"] or self.supervisor(sup["token"]) is not sup:
            return {"ok": False, "message": "Session or consent expired. Confirm both again."}
        request = {"requestKey": str(uuid.uuid4()), "kioskId": self.settings["kioskId"], "supervisorId": sup["id"]}
        # Write before sending so even a crash after commit can recover the original reference.
        with self.store.tx():
            if self.store.meta("enrollment_request"):
                return {"ok": False, "message": "Check the previous enrollment before starting another."}
            self.store.set_meta("enrollment_request", request)
        return self._send_enrollment(sup, request, {
            "worker": worker, "embeddings": [base64.b64encode(e.tobytes()).decode() for e in embs],
            "modelVersion": self.kit.pipeline.model_version, "consentAgeMs": age,
        })

    # ------------------------------------------------------------------ display
    def display(self) -> dict:
        counts = self.store.counts()
        st = self.sync.status
        if not st["authorized"]:
            line = "Kiosk not authorized"
        elif not st["online"] and counts["queuedPunches"]:
            line = "Offline — punches are saved and will upload"
        elif not st["online"]:
            line = "Offline"
        else:
            line = "Online"
        recent = [{"name": p["name"], "type": p["type"], "time": self.time_text(p["occurred_at"])}
                  for p in self.store.recent_punches()]
        rejected = ", ".join(f"{g['count']} {'manual' if g['source'] == 'manual' else 'face'}: "
                             f"{REJECTED_TEXT.get(g['code'], g['code'])}" for g in self.store.rejected_groups())
        waiting = ", ".join(f"{g['count']}: {REJECTED_TEXT.get(g['code'], g['code'])}" for g in self.store.waiting_groups())
        mode, box = self.state.mode, self.face_box
        if box and not (mode in (S.RECORDING, S.RECORDED, S.REJECTED)
                        or (mode in S.SCANNING and self.clock() - box[1] < FACE_BOX_FRESH_S)):
            box = None
        return {**S.screen(self.state), "status": line, "kiosk": self.settings.get("name", ""),
                # None until the server has said what this kiosk records: never show a guess on the door.
                "direction": self.settings["direction"] if self.settings.get("kioskId") else None,
                "recent": recent, "queued": counts["queuedPunches"], "quarantined": counts["quarantinedPunches"],
                "rejected": rejected, "waiting": waiting, "manualOff": not self.manual_punches_on(),
                "clockOffsetMs": st["clockOffsetMs"], "clockStatus": st["clockStatus"],
                "timezone": self.settings.get("timezone"), "face": box[0] if box else None}

    # ------------------------------------------------------------------ run
    def run(self) -> None:
        from .ui import serve
        self.load_kit()
        server = serve(self, self.cfg.ui_port)
        self.sync.start()
        last_kit_try = self.clock()
        try:
            while not self.stopping.is_set():
                try:
                    self.step_once()
                except Exception:
                    log.exception("frame failed")
                    time.sleep(0.5)
                if not self.kit and self.clock() - last_kit_try > 60:
                    last_kit_try = self.clock()
                    self.load_kit()
        finally:
            self.sync.stop()
            server.shutdown()
            self.camera.close()


def _f(x) -> float | None:
    return None if x is None else float(x)


def _face_box(detection, shape, now: float) -> tuple[list[float], float] | None:
    """A detection (fwg_face Detection or a bare (x1, y1, x2, y2)) as fractions of the frame, for the display."""
    box = getattr(detection, "box", detection)
    if box is None:
        return None
    h, w = shape[:2]
    x1, y1, x2, y2 = (float(v) for v in box)
    clip = lambda v: round(min(max(v, 0.0), 1.0), 3)  # noqa: E731
    return [clip(x1 / w), clip(y1 / h), clip(x2 / w), clip(y2 / h)], now
