"""Liveness interface (R-MATCH-06, CONTRACT.md 7.6). No model is pinned in this build.

`constants.face.liveness` stays null until an eval run shows a passive anti-spoof model does not
reject real workers at the door; until then a kiosk with `livenessRequired` reports
`liveness_required_unavailable` and offers manual punch only.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol

import numpy as np

from .detect import Detection


@dataclass(frozen=True)
class LivenessResult:
    live: bool
    score: float


class LivenessChecker(Protocol):
    available: bool

    def check(self, frame: np.ndarray, detection: Detection) -> LivenessResult: ...


class NullLiveness:
    """Not configured: `available` is False and `check` refuses (never silently 'passes')."""

    available = False

    def check(self, frame: np.ndarray, detection: Detection) -> LivenessResult:
        raise RuntimeError("liveness is not configured (constants.face.liveness is null)")
