"""Offline prototype only. No credential reader, live transport or physical inputs."""
from __future__ import annotations

if __name__ == "__main__":
    raise SystemExit("STOP: authenticated read-only binding and isolated bench receipts unavailable")

import base64
from dataclasses import dataclass
from hashlib import sha256
import os
from pathlib import Path
import sqlite3
import time
import uuid

import numpy as np

from fwg_kiosk import fake_face, state
from fwg_kiosk.app import Kiosk
from fwg_kiosk.camera import Frame
from fwg_kiosk.config import Config
from fwg_kiosk.face import FaceKit
from fwg_kiosk.store import wall_ms
from isolation import (APPROVED, MODEL, STEPS, TEMPLATE, FakeBackend, Stop, check_rejection,
                       encoded, require, unit_vector, validate_fixture)


@dataclass(frozen=True)
class Sample:
    """Legacy guard fixture only. No independent monitor or source freshness proof."""
    device: str
    grant: str
    at: float
    pid: int
    restarts: int
    healthy: bool
    watchdog: bool
    v2_off: bool
    queues_clear: bool


class Interlock:
    def __init__(self, observe, ntp, clock=time.monotonic):
        self.observe, self.ntp, self.clock = observe, ntp, clock
        self.deadline = clock() + 60
        self.baseline = None
        self.last = None

    def check(self):
        # Bypass the normal 60 s NTP cache even for the final operation.
        require(self.ntp() is True, "fresh NTP check failed")
        s = self.observe()
        require(type(s) is Sample and s.device == APPROVED.device and s.grant == APPROVED.grant,
                "missing or foreign monitor")
        now = self.clock()
        require(now < self.deadline and 0 <= now - s.at <= 2
                and (self.last is None or self.last <= s.at), "monitor stale or deadline expired")
        require(type(s.pid) is int and s.pid > 0 and type(s.restarts) is int and s.restarts >= 0
                and s.healthy is True and s.watchdog is True and s.v2_off is True
                and s.queues_clear is True, "V1 interlock")
        if self.baseline is None:
            self.baseline = (s.pid, s.restarts)
        require(self.baseline == (s.pid, s.restarts), "V1 restarted")
        self.last = s.at


def flush_dir(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


class Budget:
    """Consume a fixed grant before the first effect, including crash/timeout paths."""
    def __init__(self, service, guard, root: Path):
        require(type(service) is FakeBackend, "local backend only")
        guard.check()
        require(service.inspect() == APPROVED, "unverified preflight")
        guard.check()
        require(root.resolve(strict=True) == root and root.stat().st_uid == os.getuid()
                and not root.stat().st_mode & 0o077, "private cache root required")
        self.service, self.guard = service, guard
        self.owner = uuid.uuid4().hex
        self.index = 0
        self.closed = False
        self.path = root / APPROVED.grant
        # Never reopen, overwrite or remove a previous run, even an empty marker.
        try:
            self.path.mkdir(mode=0o700)
        except FileExistsError:
            raise Stop("grant already claimed locally") from None
        flush_dir(root)
        self.mark("claimed")

    def mark(self, phase):
        with (self.path / "journal.jsonl").open("a", encoding="utf8") as f:
            f.write(encoded(dict(owner=self.owner, phase=phase, step=self.index)) + "\n")
            f.flush()
            os.fsync(f.fileno())
        flush_dir(self.path)

    def post(self, operation, body):
        require(not self.closed, "budget closed")
        self.closed = True
        require(self.index < len(STEPS) and STEPS[self.index] == operation, "unexpected operation")
        if operation == "rejection":
            check_rejection(body)
        self.mark("intent")
        self.guard.check()
        status, response = self.service.exchange(self.owner, self.index, operation, body)
        require(status == 200, "unexpected status")
        require(set(response) == {"owner", "grant", "step", "result"}
                and response["owner"] == self.owner and response["grant"] == APPROVED.grant
                and response["step"] == operation, "foreign response")
        result = response["result"]
        if operation == "snapshot":
            require(set(result) == {"receipt", "rows", "sequence", "full", "done"}
                    and result["full"] is True and result["done"] is True
                    and result["sequence"] == APPROVED.sequence, "not one complete snapshot")
            expected = sha256(encoded([APPROVED.grant, self.owner, APPROVED.sequence]).encode()).hexdigest()
            require(result["receipt"] == expected, "unbound receipt")
            validate_fixture(result["rows"])
        elif operation == "confirm_cache":
            require(result == body, "unconfirmed private receipt")
        elif operation == "rejection":
            require(result == {"key": body["key"], "status": "created"}, "attempt unconfirmed")
        else:
            require(result == {}, "unexpected health payload")
        self.mark("confirmed")
        self.index += 1
        self.closed = self.index == len(STEPS)
        return result


class Noise:
    ok = True
    generation = 1

    def __init__(self, probe):
        require(type(probe) is bytes and sha256(probe).hexdigest() == APPROVED.probe, "wrong probe")
        self.image = np.frombuffer(probe, dtype=np.uint8).reshape(120, 160, 3)
        self.left = 4

    def read(self):
        require(self.left > 0, "frame budget exhausted")
        self.left -= 1
        return Frame(self.image.copy(), time.monotonic(), wall_ms(), self.generation)

    def close(self):
        self.image = None


class CheckedPipeline(fake_face.FakePipeline):
    def analyze(self, pixels):
        result = super().analyze(pixels)
        require(result.issue is None, "unusable fixture")
        unit_vector(result.embedding)  # before matcher normalization or scoring
        return result


class NegativeOnly(Kiosk):
    def ntp_synced(self):
        return self.api.guard.ntp() is True

    def _analyse(self, frame):
        event = super()._analyse(frame)
        require(isinstance(event, state.FaceFrame) and not event.match.approved and
                not event.match.passed and event.match.decision == "rejected_unknown",
                "unexpected recognition result")
        return event

    def _run(self, effect):
        require(isinstance(effect, (state.ResetMatcher, state.WriteAttempt)), "forbidden effect")
        if isinstance(effect, state.WriteAttempt):
            require(effect.decision == "rejected_unknown" and effect.liveness == "not_checked",
                    "unexpected decision")
        return super()._run(effect)


def deny_punches(action, table, column, db, trigger):
    if table == "outbox_punches" and action in (sqlite3.SQLITE_INSERT, sqlite3.SQLITE_UPDATE,
                                                 sqlite3.SQLITE_DELETE):
        return sqlite3.SQLITE_DENY
    return sqlite3.SQLITE_OK


def verify_cache(store, validate=validate_fixture):
    rows = []
    for r in store.q("SELECT * FROM roster ORDER BY sequence"):
        require(r["active"] in (0, 1) and (r["embedding"] is None) == (r["model_version"] is None),
                "invalid cached row")
        template = None
        if r["embedding"] is not None:
            template = {"modelVersion": r["model_version"],
                        "embedding": base64.b64encode(r["embedding"]).decode()}
        rows.append({"id": r["worker_id"], "employeeId": r["employee_id"], "name": r["name"],
                     "active": bool(r["active"]), "department": r["department"],
                     "sequence": r["sequence"], "template": template})
    validate(rows)
    require(not store.q("SELECT 1 FROM supervisors") and not store.q("SELECT 1 FROM outbox_punches"),
            "foreign cache contents")


def receive_roster(k):
    snapshot = k.api.post("snapshot", {"full": True})
    k.store.apply_roster("full", snapshot["rows"])
    verify_cache(k.store)
    k.reload_roster()
    require(list(k.templates) == [APPROVED.worker] and
            sha256(k.templates[APPROVED.worker]).hexdigest() == TEMPLATE and not k.degraded(),
            "cache does not match approved template")
    k.api.post("confirm_cache", {"receipt": snapshot["receipt"], "sequence": APPROVED.sequence})


def encounter(k):
    for _ in range(4):
        k.api.guard.check()
        k.step_once()
        k.api.guard.check()
        if k.state.mode == state.REJECTED:
            break
        require(k.state.mode in state.SCANNING, "unexpected state")
    require(k.state.mode == state.REJECTED, "no terminal rejection")
    require(not k.store.q("SELECT 1 FROM outbox_punches") and
            len(k.store.q("SELECT 1 FROM outbox_attempts")) == 1, "outbox mismatch")
    pending = k.store.pending("outbox_attempts", 2)
    require(len(pending) == 1, "unexpected pending count")
    result = k.api.post("rejection", pending[0])
    k.store.apply_results("outbox_attempts", [result])
    require(not any(k.store.counts().values()) and
            k.store.q("SELECT status FROM outbox_attempts")[0]["status"] == "synced", "unexpected queue")


def run(service, guard, root, probe):
    """Only used by the offline tests. The prototype has no connected mode."""
    camera = Noise(probe)
    api = k = None
    try:
        api = Budget(service, guard, root)
        config = Config(server_url=APPROVED.origin, camera="noise", credential_file="",
                        model_dir="", face="synthetic", data_dir=str(api.path))
        k = NegativeOnly(config, camera=camera, api=api)
        k.store.db.set_authorizer(deny_punches)
        fake = fake_face.kit("")
        k.kit = FaceKit(CheckedPipeline(), fake.make_matcher, fake.liveness)
        require(k.kit.pipeline.model_version == MODEL, "model version")
        api.post("open", {"ntp": True, "v1": True})
        receive_roster(k)
        encounter(k)
        verify_cache(k.store)
        api.post("finish", {"ntp": True, "v1": True})
        guard.check()
        api.mark("complete")
    finally:
        if api is not None:
            api.closed = True
        camera.close()
        if k is not None:
            k.store.db.close()
