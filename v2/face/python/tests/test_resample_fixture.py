"""spec/fixtures/face/resample.json is cv2's own output, so face/web can check its resize/warp against it."""
import json

import cv2
import numpy as np

from conftest import FIXTURES
from fwg_face.align import warp

PATH = FIXTURES / "resample.json"


def build() -> dict:
    rng = np.random.default_rng(7)
    src = rng.integers(0, 256, (29, 37, 3), dtype=np.uint8)
    m = np.array([[0.9, -0.3, 4.2], [0.3, 0.9, -2.7]])
    return {
        "$comment": "Random noise (not a face). Regenerate: python -c 'from test_resample_fixture import write; write()'",
        "src": {"width": 37, "height": 29, "data": src.reshape(-1).tolist()},
        "resize": [{"width": w, "height": h, "data": cv2.resize(src, (w, h), interpolation=cv2.INTER_LINEAR).reshape(-1).tolist()}
                   for w, h in ((20, 15), (61, 47))],
        "warp": {"matrix": m.reshape(-1).tolist(), "width": 24, "height": 22, "data": warp(src, m, (24, 22), 0).reshape(-1).tolist()},
    }


def write() -> None:
    PATH.write_text(json.dumps(build(), separators=(",", ":")) + "\n")


def test_fixture_is_current_cv2_output():
    assert json.loads(PATH.read_text()) == build()
