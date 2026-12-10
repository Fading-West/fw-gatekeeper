"""Dev/test stand-in for fwg_face's models (no ONNX files). Not for production.

The "embedding" of a frame is a deterministic unit vector derived from its pixels, so a still image
always matches a template made from the same image. Matching is the real `fwg_face.FreshFaceMatcher`
(pure numpy), so the kiosk is tested against the matcher it runs with. Use with
`face = "fwg_kiosk.fake_face:kit"`.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass

import numpy as np

from .config import constants
from .face import FaceKit


def embedding_for(bgr: np.ndarray) -> np.ndarray:
    seed = int.from_bytes(hashlib.sha256(np.ascontiguousarray(bgr).tobytes()).digest()[:8], "little")
    v = np.random.default_rng(seed).standard_normal(constants()["face"]["recognizer"]["embeddingDim"])
    return (v / np.linalg.norm(v)).astype(np.float32)


@dataclass
class Analysis:
    issue: str | None
    detection: tuple | None
    embedding: np.ndarray | None


class FakePipeline:
    def __init__(self):
        self.model_version = constants()["face"]["modelVersion"]

    def analyze(self, bgr: np.ndarray) -> Analysis:
        if bgr.std() < 1.0:  # blank frame = nobody there
            return Analysis("no_face", None, None)
        h, w = bgr.shape[:2]
        return Analysis(None, (0.0, 0.0, float(w), float(h)), embedding_for(bgr))


class NoLiveness:
    available = False


def kit(model_dir: str) -> FaceKit:
    from fwg_face import FreshFaceMatcher
    return FaceKit(FakePipeline(), FreshFaceMatcher, NoLiveness())
