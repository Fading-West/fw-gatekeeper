"""Dev/test stand-in for fwg_face with the same interface (no models). Not for production.

The "embedding" of a frame is a deterministic unit vector derived from its pixels, so a still image
always matches a template made from the same image. Use with `face = "fwg_kiosk.fake_face:kit"`.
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


@dataclass
class Result:
    worker_id: str | None
    best: float
    second: float | None
    margin: float | None
    decision: str
    approved: bool


class FakePipeline:
    def __init__(self):
        self.model_version = constants()["face"]["modelVersion"]

    def analyze(self, bgr: np.ndarray) -> Analysis:
        if bgr.std() < 1.0:  # blank frame = nobody there
            return Analysis("no_face", None, None)
        h, w = bgr.shape[:2]
        return Analysis(None, (0.0, 0.0, float(w), float(h)), embedding_for(bgr))


class FakeMatcher:
    """Approves after `consecutiveFrames` passing frames of one worker (a simplification of R-MATCH)."""

    def __init__(self, threshold: float, min_margin: float):
        self.threshold, self.min_margin = threshold, min_margin
        self.need = constants()["recognition"]["consecutiveFrames"]
        self.templates: dict[str, np.ndarray] = {}
        self.run: tuple[str | None, int] = (None, 0)

    def set_roster(self, templates: dict[str, np.ndarray]) -> None:
        self.templates, self.run = dict(templates), (None, 0)

    def match(self, embedding: np.ndarray, frame_ts: float) -> Result:
        ranked = sorted(((float(np.dot(t, embedding)), wid) for wid, t in self.templates.items()), reverse=True)
        best, wid = ranked[0] if ranked else (0.0, None)
        second = ranked[1][0] if len(ranked) > 1 else None
        margin = None if second is None else best - second
        ambiguous = margin is not None and margin <= self.min_margin
        passing = best >= self.threshold and not ambiguous
        count = self.run[1] + 1 if passing and self.run[0] == wid else (1 if passing else 0)
        self.run = (wid if passing else None, count)
        decision = ("accepted" if passing else "rejected_ambiguous" if ambiguous else
                    "near_miss" if best >= self.threshold - constants()["recognition"]["nearMissMargin"]
                    else "rejected_unknown")
        approved = count >= self.need
        if approved:
            self.run = (None, 0)
        return Result(wid if passing else None, best, second, margin, decision, approved)


class NoLiveness:
    available = False


def kit(model_dir: str) -> FaceKit:
    return FaceKit(FakePipeline(), FakeMatcher, NoLiveness())
