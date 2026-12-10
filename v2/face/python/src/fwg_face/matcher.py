"""Door matcher (port of v1 pi-kiosk/matching.py; rules R-MATCH-01..05, CONTRACT.md 7.6)."""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from typing import Literal

import numpy as np

from .constants import load_constants

Decision = Literal["accepted", "near_miss", "rejected_ambiguous", "rejected_unknown"]


@dataclass(frozen=True)
class MatchResult:
    """One frame's outcome.

    worker_id: best-ranked candidate (None only with an empty roster); a punch needs `approved`.
    best/second/margin: current-frame scores, or the smoothed (mean) scores once the frame passed.
    passed: this frame alone met threshold and margin. streak: consecutive passing frames so far.
    """

    worker_id: str | None
    best: float | None
    second: float | None
    margin: float | None
    decision: Decision
    approved: bool
    passed: bool
    streak: int


def has_margin(best: float, second: float | None, min_margin: float) -> bool:
    """R-MATCH-02: a lone candidate needs no separation; otherwise best - second must exceed it."""
    return second is None or best - second > min_margin


class FreshFaceMatcher:
    """Approve a worker after `consecutiveFrames` passing frames of the same identity.

    A frame passes on its own scores (threshold + margin); a failing frame, an identity change,
    a roster change, a non-increasing timestamp or a gap over `maxFrameGapSeconds` clears history.
    Approval also requires the mean of the passing embeddings to still rank that worker first,
    at or above threshold, with margin: averaging never rescues a failing frame.
    """

    def __init__(self, threshold: float, min_margin: float, *, window: int | None = None,
                 max_gap_seconds: float | None = None) -> None:
        r = load_constants()["recognition"]
        self.threshold = float(threshold)
        self.min_margin = float(min_margin)
        self.near_miss = float(r["nearMissMargin"])
        self.window = int(window if window is not None else r["consecutiveFrames"])
        self.max_gap = float(max_gap_seconds if max_gap_seconds is not None else r["maxFrameGapSeconds"])
        self._dim = int(load_constants()["face"]["recognizer"]["embeddingDim"])
        self._ids: list[str] = []
        self._matrix = np.zeros((0, self._dim))
        self._history: deque[np.ndarray] = deque(maxlen=max(1, self.window))
        self._identity: str | None = None
        self._last_ts: float | None = None

    def __len__(self) -> int:
        return len(self._history)

    def clear(self) -> None:
        self._history.clear()
        self._identity = None
        self._last_ts = None

    def set_roster(self, templates: dict[str, np.ndarray]) -> None:
        """worker_id -> template (any dimension consistent across the roster). Clears history."""
        self.clear()
        self._ids = list(templates)
        rows = [np.asarray(templates[k], dtype=np.float64).reshape(-1) for k in self._ids]
        if rows:
            self._dim = rows[0].shape[0]
        m = np.stack(rows) if rows else np.zeros((0, self._dim))
        if m.ndim != 2 or (rows and any(r.shape != rows[0].shape for r in rows)) or not np.isfinite(m).all():
            raise ValueError("roster templates must be finite vectors of one dimension")
        norms = np.linalg.norm(m, axis=1, keepdims=True)
        norms[norms == 0] = 1.0
        self._matrix = m / norms

    def _rank(self, v: np.ndarray) -> list[tuple[float, int]]:
        n = float(np.linalg.norm(v))
        s = self._matrix @ (v / n if n > 0 else v)
        return sorted(((float(x), i) for i, x in enumerate(s)), key=lambda t: (-t[0], t[1]))

    def _result(self, ranked: list[tuple[float, int]], approved: bool, passed: bool) -> MatchResult:
        if not ranked:
            return MatchResult(None, None, None, None, "rejected_unknown", False, False, len(self))
        best, idx = ranked[0]
        second = ranked[1][0] if len(ranked) > 1 else None
        decision: Decision
        if approved:
            decision = "accepted"
        elif not has_margin(best, second, self.min_margin):
            decision = "rejected_ambiguous"
        elif best >= self.threshold - self.near_miss:
            decision = "near_miss"
        else:
            decision = "rejected_unknown"
        return MatchResult(self._ids[idx], best, second, None if second is None else best - second,
                           decision, approved, passed, len(self))

    def match(self, embedding: np.ndarray, frame_ts: float) -> MatchResult:
        v = np.asarray(embedding, dtype=np.float64).reshape(-1)
        if v.shape != (self._matrix.shape[1],) or not np.isfinite(v).all():
            self.clear()
            raise ValueError("embedding must be finite and match the roster dimension")
        ranked = self._rank(v)
        if not ranked:
            self.clear()
            return self._result(ranked, False, False)
        best, idx = ranked[0]
        second = ranked[1][0] if len(ranked) > 1 else None
        if best < self.threshold or not has_margin(best, second, self.min_margin):
            self.clear()
            return self._result(ranked, False, False)
        worker = self._ids[idx]
        stale = self._last_ts is not None and (frame_ts <= self._last_ts or frame_ts - self._last_ts > self.max_gap)
        if worker != self._identity or stale:
            self.clear()
        self._identity, self._last_ts = worker, frame_ts
        norm = float(np.linalg.norm(v))
        self._history.append(v / norm if norm > 0 else v.copy())  # unit frames: no frame outweighs another
        smoothed = self._rank(np.mean(np.stack(self._history), axis=0))
        s_best, s_idx = smoothed[0]
        s_second = smoothed[1][0] if len(smoothed) > 1 else None
        agrees = s_idx == idx and s_best >= self.threshold and has_margin(s_best, s_second, self.min_margin)
        if not agrees:
            self.clear()
            # The frame passed alone but the smoothed evidence is ambiguous or points elsewhere.
            return self._result(smoothed, False, True)
        return self._result(smoothed, len(self._history) >= self.window, True)
