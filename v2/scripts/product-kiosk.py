"""Exercise the unpacked release against an isolated loopback router. No device files."""
import importlib.util
import json
import os
from pathlib import Path
import sys

import numpy as np

if not sys.flags.isolated or os.environ.get("FWG_PRODUCT_TEST") != "isolated":
    sys.exit("Use the isolated candidate builder")
release = Path(os.environ["FWG_PRODUCT_RELEASE"]).resolve()
sys.path[:0] = [str(release / path) for path in ("kiosk/src", "face/python/src")]
from fwg_kiosk import __version__, state
from fwg_kiosk.api import Api
from fwg_kiosk.app import Kiosk
from fwg_kiosk.camera import Frame
from fwg_kiosk.config import Config
from fwg_face import FreshFaceMatcher

assert release.name == "fwg-kiosk-" + __version__
assert all(Path(sys.modules[c.__module__].__file__).is_relative_to(release) for c in (Kiosk, FreshFaceMatcher))
# Only the image-to-vector adapter comes from the test tree. Its relative
# imports resolve to the actual packaged code. No model or input image is read.
spec = importlib.util.spec_from_file_location("fwg_kiosk.simulated", "kiosk/src/fwg_kiosk/fake_face.py")
adapter = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = adapter
spec.loader.exec_module(adapter)
noise = np.random.default_rng(917).integers(0, 256, (120, 160, 3), dtype=np.uint8)
request = json.load(sys.stdin)
if request["step"] == "vector":
    print(json.dumps(adapter.embedding_for(noise).tolist()))
    sys.exit(0)


class Camera:
    ok = True
    generation = 1
    tick = 0

    def clock(self):
        return 1000 + self.tick / 10

    def read(self):
        self.tick += 1
        return Frame(noise, self.clock(), request["now"], self.generation)

    def close(self):
        pass


camera = Camera()
port = int(request["port"])
assert 0 < port < 65536
cfg = Config(server_url=f"http://127.0.0.1:{port}", credential_file="", data_dir=request["data"],
             assume_ntp_synced=True, face="fwg_kiosk.simulated:kit", model_dir="")
api = Api(cfg.server_url, lambda: request["token"], lambda: request["now"])
kiosk = Kiosk(cfg, camera=camera, clock=camera.clock, api=api)
kiosk.store.clock_ms = lambda: request["now"]
try:
    kiosk.load_kit()
    assert kiosk.kit and kiosk.kit.make_matcher is FreshFaceMatcher
    before = kiosk.store.counts()
    ok = kiosk.sync.cycle()
    if request["step"] == "scan":
        assert ok and kiosk.sync.status["authorized"]
        for _ in range(30):
            kiosk.step_once()
            if kiosk.state.mode == state.RECORDED:
                break
        assert kiosk.state.mode == state.RECORDED and kiosk.store.counts()["queuedPunches"] == 1
        ok = kiosk.sync.cycle()
    print(json.dumps(dict(ok=ok, authorized=kiosk.sync.status["authorized"],
                          error=kiosk.sync.status["error"], version=__version__,
                          before=before, after=kiosk.store.counts(),
                          sequence=kiosk.store.meta("roster_sequence"),
                          roster=len(kiosk.store.workers()), matched=list(kiosk.templates))))
finally:
    kiosk.store.db.close()
