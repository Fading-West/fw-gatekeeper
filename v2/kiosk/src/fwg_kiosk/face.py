"""Face kit: builder B's `fwg_face` (CONTRACT 7.7), or a `module:callable` stand-in for tests/sims."""

from __future__ import annotations

import importlib
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable


@dataclass
class FaceKit:
    pipeline: Any  # .model_version, .analyze(bgr) -> .issue/.detection/.embedding
    make_matcher: Callable[[float, float], Any]  # (threshold, min_margin) -> .set_roster / .match
    liveness: Any  # .available, .check(frame, detection) -> .live


def load_face(spec: str, model_dir: str) -> FaceKit:
    if spec == "fwg_face":
        import fwg_face as F
        return FaceKit(F.FacePipeline(Path(model_dir), download=False), F.FreshFaceMatcher, F.NullLiveness())
    module, _, attr = spec.partition(":")
    return getattr(importlib.import_module(module), attr)(model_dir)


def issue_code(issue) -> str | None:
    """QualityIssue may be an enum or a string; normalize to 'no_face' etc."""
    if issue is None:
        return None
    return str(getattr(issue, "value", None) or getattr(issue, "name", None) or issue).lower()
