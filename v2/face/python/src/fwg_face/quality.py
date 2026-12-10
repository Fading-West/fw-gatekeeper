"""Quality gate (R-ENROLL-01) and enrollment consistency (R-ENROLL-02/03).

Python twin of face/web/math.ts and the gate in face/web/pipeline.ts; shared cases live in
spec/fixtures/face/consistency.json and must pass in both languages.
"""
from __future__ import annotations

import math
from typing import Literal, Sequence

import numpy as np

from .constants import load_constants
from .detect import Detection

QualityIssue = Literal["no_face", "multiple_faces", "face_too_small"]


def box_area(box: Sequence[float]) -> float:
    return (box[2] - box[0]) * (box[3] - box[1])


def primary_face(dets: Sequence[Detection]) -> Detection | None:
    """Largest box by area; ties keep the earlier (higher-score) detection."""
    best = None
    for d in dets:
        if best is None or box_area(d.box) > box_area(best.box):
            best = d
    return best


def quality_issue(boxes: Sequence[Sequence[float]]) -> QualityIssue | None:
    """CONTRACT 7.4, in order: no_face, multiple_faces, face_too_small."""
    e = load_constants()["enrollment"]
    if not boxes:
        return "no_face"
    areas = sorted((box_area(b) for b in boxes), reverse=True)
    if len(areas) > 1 and areas[1] >= e["competingFaceAreaRatio"] * areas[0]:
        return "multiple_faces"
    p = max(boxes, key=box_area)
    if min(p[2] - p[0], p[3] - p[1]) < e["minFacePx"]:
        return "face_too_small"
    return None


def _check(v: np.ndarray, dim: int) -> np.ndarray:
    v = np.asarray(v, dtype=np.float64).reshape(-1)
    if v.shape != (dim,):
        raise ValueError(f"embedding must have {dim} values")
    if not np.isfinite(v).all():
        raise ValueError("embedding has non-finite values")
    return v


def cosine(a: np.ndarray, b: np.ndarray) -> float:
    """Cosine similarity in float64. Raises ValueError on dimension mismatch or non-finite values."""
    a = np.asarray(a, dtype=np.float64).reshape(-1)
    b = np.asarray(b, dtype=np.float64).reshape(-1)
    if a.shape != b.shape:
        raise ValueError("embedding dimension mismatch")
    if not (np.isfinite(a).all() and np.isfinite(b).all()):
        raise ValueError("embedding has non-finite values")
    d = float(np.linalg.norm(a) * np.linalg.norm(b))
    return float(np.dot(a, b)) / d if d > 0 else 0.0


def _round4(x: float) -> float:
    return math.floor(x * 1e4 + 0.5) / 1e4  # same as JS Math.round(x * 1e4) / 1e4


def consistency_gate(
    embs: Sequence[np.ndarray], min_pairwise: float | None = None, min_good: int | None = None,
) -> tuple[bool, list[int], list[tuple[int, int, float]]]:
    """R-ENROLL-02: (ok, kept, disagreeing). Same algorithm as consistencyGate in face/web/math.ts:
    keep all if every pair agrees; else drop the single embedding with the lowest mean similarity to
    the others (ties: the later one) and re-check once. ok requires len(kept) >= min_good."""
    C = load_constants()
    min_pairwise = C["enrollment"]["minPairwiseSimilarity"] if min_pairwise is None else min_pairwise
    min_good = C["enrollment"]["minGoodFrames"] if min_good is None else min_good
    dim = C["face"]["recognizer"]["embeddingDim"]
    vs = [_check(e, dim) for e in embs]
    n = len(vs)
    if n == 0:
        return False, [], []
    sims = [[cosine(a, b) for b in vs] for a in vs]

    def failing(idx: list[int]) -> list[tuple[int, int, float]]:
        return [(i, j, _round4(sims[i][j])) for p, i in enumerate(idx) for j in idx[p + 1:]
                if sims[i][j] < min_pairwise]

    everyone = list(range(n))
    disagreeing = failing(everyone)
    kept = everyone
    if disagreeing:
        means = [(sum(sims[i]) - sims[i][i]) / (n - 1) for i in everyone]
        low = min(means)
        outlier = max(i for i in everyone if abs(means[i] - low) <= 1e-8 + 1e-5 * abs(low))
        remaining = [i for i in everyone if i != outlier]
        kept = [] if failing(remaining) else remaining
    ok = len(kept) >= min_good
    return ok, (kept if ok else []), disagreeing


def l2normalize(v: np.ndarray) -> np.ndarray:
    v = np.asarray(v, dtype=np.float64).reshape(-1)
    n = float(np.linalg.norm(v))
    return (v / n if n > 0 else v).astype(np.float32)


def mean_template(embs: Sequence[np.ndarray]) -> np.ndarray:
    """R-ENROLL-03: L2-normalize(mean of L2-normalized embeddings), float32."""
    if len(embs) == 0:
        raise ValueError("no embeddings")
    acc = np.mean([l2normalize(e).astype(np.float64) for e in embs], axis=0)
    return l2normalize(acc)
