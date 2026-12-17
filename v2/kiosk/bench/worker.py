"""Pipe-only fixture worker. No standalone or connected entry point."""
import os
import sys
from pathlib import Path

if __name__ != "__main__" or os.environ.get("FWG_FIXTURE_CHILD") != "offline-v2":
    raise SystemExit("STOP: only the isolated client supervisor may launch this worker")

# Linux fixture process only. Arm before reading a fixture or opening a cache.
# Check the expected parent after prctl to cover death during startup.
import ctypes
import signal

if (ctypes.CDLL(None).prctl(1, signal.SIGKILL, 0, 0, 0) != 0 or
        str(os.getppid()) != os.environ.get("FWG_PARENT_PID")):
    raise SystemExit("STOP: fixture parent unavailable")

here = Path(__file__).resolve().parent
sys.path[:0] = [str(here), str(here.parent / "src"), str(here.parents[1] / "face/python/src")]
from check_offline import offline

sys.addaudithook(offline)
os.umask(0o077)
import json
import sqlite3
import time
import uuid
from hashlib import sha256

import cv2
import numpy as np
from fwg_kiosk import fake_face
from fwg_kiosk.camera import Frame
from fwg_kiosk.config import Config, constants
from fwg_kiosk.face import FaceKit
from fwg_kiosk.store import wall_ms
from isolation import MODEL, NEGATIVE_PNG, SPEC_SHA, TEMPLATE, encoded, require
from one_encounter import CheckedPipeline, NegativeOnly, deny_punches, encounter, verify_cache

ROWS = "3b772588fc93bc496571580ee8e7bc97d50872e2540b044d3196b46135b601c2"
WORKER = "0000000000000000000010056workers"


def receive():
    line = sys.stdin.buffer.readline(65537)
    require(0 < len(line) <= 65536 and line.endswith(b"\n"), "invalid pipe message")
    return json.loads(line)


def send(kind, **data):
    print(encoded({"kind": kind, **data}), flush=True)


class Parent:
    @property
    def guard(self):
        return self

    def check(self, kind="check"):
        send(kind)
        require(receive() == {"ok": True}, "observer denied")

    def ntp(self):
        self.check()
        return True

    def post(self, operation, row):
        require(operation == "rejection" and row["candidateWorkerId"] == WORKER, "unexpected route")
        send("attempt", row=row)
        # Ordinary Store keys contain hyphens. The private wire key is the same UUID in hex.
        wire = uuid.UUID(row["key"]).hex
        require(receive() == {"key": wire, "status": "created"}, "unconfirmed attempt")
        return {"key": row["key"], "status": "created"}


class Fixture:
    ok = True
    generation = 1

    def __init__(self, parent):
        self.parent = parent
        self.frames = 0
        path = Path(os.environ["FWG_NEGATIVE_PNG"])
        require(path.name == "unregistered-test.png" and path.resolve(strict=True) == path, "fixture path")
        with path.open("rb") as stream:
            raw = stream.read(2236355)
        require(sha256(raw).hexdigest() == NEGATIVE_PNG, "fixture digest")
        self.image = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
        require(self.image is not None and self.image.ndim == 3, "fixture decode")

    def read(self):
        require(self.frames < 4, "frame cap")
        self.parent.check("frame")
        self.frames += 1
        return Frame(self.image.copy(), time.monotonic(), wall_ms(), self.generation)

    def close(self):
        self.image = None


def validate(rows):
    require(sha256(encoded(rows).encode()).hexdigest() == ROWS, "wrong synthetic snapshot")


def main():
    cv2.setNumThreads(1)
    spec = (here.parents[1] / "spec/constants.json").read_bytes()
    require(sha256(spec).hexdigest() == SPEC_SHA and constants() == json.loads(spec), "spec")
    cache = Path.cwd()
    require(cache.stat().st_uid == os.getuid() and cache.stat().st_mode & 0o077 == 0, "cache")
    require(not any(cache.glob("kiosk.db*")), "cache already exists")
    parent = Parent()
    fixture = Fixture(parent)
    k = None
    try:
        send("ready", digest=NEGATIVE_PNG, model=MODEL)
        rows = receive()
        validate(rows)
        cfg = Config(server_url="memory://offline", camera="synthetic", face="synthetic",
                     credential_file="", model_dir="", data_dir=str(cache), face_authorized=False)
        k = NegativeOnly(cfg, api=parent, camera=fixture)
        k.store.db.set_authorizer(deny_punches)
        kit = fake_face.kit("")
        k.kit = FaceKit(CheckedPipeline(), kit.make_matcher, kit.liveness)
        k.store.apply_roster("full", rows)
        verify_cache(k.store, validate)
        k.reload_roster()
        require(list(k.templates) == [WORKER] and sha256(k.templates[WORKER]).hexdigest() == TEMPLATE
                and k.kit.pipeline.model_version == MODEL and not k.degraded(), "cache verification")
        send("cached", digest=ROWS)
        require(receive() == {"confirmed": True}, "confirmation")
        encounter(k)
        verify_cache(k.store, validate)
        send("complete", frames=fixture.frames)
    finally:
        fixture.close()
        if k is not None:
            k.store.db.close()


try:
    # Survives loss of the supervisor until this child closes its data store.
    # A replacement supervisor cannot reconcile a still-writing orphan.
    lease = sqlite3.connect("worker.db", timeout=0)
    try:
        lease.execute("BEGIN EXCLUSIVE")
        main()
    finally:
        lease.close()
except BaseException:
    raise SystemExit("STOP: isolated worker did not complete") from None
