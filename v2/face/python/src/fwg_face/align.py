"""5-point similarity alignment to the ArcFace 112x112 template (CONTRACT.md 7.5)."""
from __future__ import annotations

import cv2
import numpy as np


def similarity_transform(src: np.ndarray, dst: np.ndarray) -> np.ndarray:
    """Least-squares 2-D similarity (rotation, uniform scale, translation; no reflection) src -> dst.

    Closed form of Umeyama (1991) for 2-D, identical to skimage SimilarityTransform.estimate:
    with centred points, [a, b] = sum(x*u + y*v, x*v - y*u) / sum(x^2 + y^2) and M = [[a,-b,tx],[b,a,ty]].
    Returns a 2x3 float64 matrix.
    """
    src = np.asarray(src, dtype=np.float64)
    dst = np.asarray(dst, dtype=np.float64)
    sm, dm = src.mean(axis=0), dst.mean(axis=0)
    s, d = src - sm, dst - dm
    var = float((s * s).sum())
    if var == 0:
        raise ValueError("degenerate landmarks")
    a = float((s[:, 0] * d[:, 0] + s[:, 1] * d[:, 1]).sum()) / var
    b = float((s[:, 0] * d[:, 1] - s[:, 1] * d[:, 0]).sum()) / var
    tx = dm[0] - (a * sm[0] - b * sm[1])
    ty = dm[1] - (b * sm[0] + a * sm[1])
    return np.array([[a, -b, tx], [b, a, ty]], dtype=np.float64)


def apply_transform(m: np.ndarray, pts: np.ndarray) -> np.ndarray:
    pts = np.asarray(pts, dtype=np.float64)
    return pts @ m[:, :2].T + m[:, 2]


def warp(frame: np.ndarray, m: np.ndarray, size: tuple[int, int], border: int) -> np.ndarray:
    return cv2.warpAffine(frame, m, size, flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT,
                          borderValue=(border, border, border))
