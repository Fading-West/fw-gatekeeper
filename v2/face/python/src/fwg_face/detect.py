"""SCRFD preprocessing, anchor decoding and NMS (CONTRACT.md 7.2-7.3). Pure numpy + cv2.resize."""
from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache
from typing import Any, Sequence

import cv2
import numpy as np


@dataclass(frozen=True)
class Detection:
    box: tuple[float, float, float, float]  # x1, y1, x2, y2 in source pixels
    score: float
    landmarks: np.ndarray  # (5, 2) float32: left_eye, right_eye, nose, mouth_left, mouth_right


def letterbox_size(h: int, w: int, size: int) -> tuple[int, int, float]:
    """(new_h, new_w, det_scale) for an H x W image fitted into size x size, top-left aligned."""
    if h / w > 1:
        new_h, new_w = size, int(size / (h / w))
    else:
        new_w, new_h = size, int(size * h / w)
    return new_h, new_w, new_h / h


def preprocess(frame_bgr: np.ndarray, det: dict[str, Any]) -> tuple[np.ndarray, float]:
    """BGR uint8 frame -> (1,3,S,S) float32 RGB blob and det_scale."""
    size = det["inputSize"][0]
    h, w = frame_bgr.shape[:2]
    new_h, new_w, scale = letterbox_size(h, w, size)
    canvas = np.zeros((size, size, 3), dtype=np.uint8)
    canvas[:new_h, :new_w] = cv2.resize(frame_bgr, (new_w, new_h), interpolation=cv2.INTER_LINEAR)
    rgb = canvas[:, :, ::-1].astype(np.float32)
    blob = (rgb - det["mean"]) / det["std"]
    return np.ascontiguousarray(blob.transpose(2, 0, 1)[None]), scale


@lru_cache(maxsize=16)
def anchor_centers(size: int, stride: int, per_location: int) -> np.ndarray:
    """(N, 2) anchor centres, row-major (y outer, x inner), each repeated per_location times."""
    n = size // stride
    ys, xs = np.mgrid[:n, :n]
    centers = np.stack([xs, ys], axis=-1).reshape(-1, 2).astype(np.float32) * stride
    return np.repeat(centers, per_location, axis=0)


def decode(outputs: Sequence[np.ndarray], det_scale: float, det: dict[str, Any]) -> list[Detection]:
    """Decode the 9 SCRFD outputs (scores x3, boxes x3, landmarks x3 by stride) and apply NMS."""
    size, strides = det["inputSize"][0], det["strides"]
    k = len(strides)
    scores, boxes, kpss = [], [], []
    for i, s in enumerate(strides):
        sc = np.asarray(outputs[i]).reshape(-1)
        bb = np.asarray(outputs[i + k]).reshape(-1, 4) * s
        kp = np.asarray(outputs[i + 2 * k]).reshape(-1, 10) * s
        c = anchor_centers(size, s, det["anchorsPerLocation"])
        keep = np.flatnonzero(sc >= det["scoreThreshold"])
        if keep.size == 0:
            continue
        cc, bb, kp = c[keep], bb[keep], kp[keep]
        scores.append(sc[keep])
        boxes.append(np.concatenate([cc - bb[:, :2], cc + bb[:, 2:]], axis=1))
        kpss.append(np.tile(cc, 5) + kp)
    if not scores:
        return []
    sc = np.concatenate(scores)
    bx = np.concatenate(boxes) / det_scale
    kp = np.concatenate(kpss) / det_scale
    keep = nms(bx, sc, det["nmsIouThreshold"])
    return [
        Detection(box=tuple(float(v) for v in bx[i]), score=float(sc[i]),
                  landmarks=kp[i].reshape(5, 2).astype(np.float32))
        for i in keep
    ]


def nms(boxes: np.ndarray, scores: np.ndarray, iou_threshold: float) -> list[int]:
    """insightface NMS: +1 pixel areas, suppress IoU > threshold. Returns kept indexes by score desc."""
    x1, y1, x2, y2 = (boxes[:, j] for j in range(4))
    areas = (x2 - x1 + 1) * (y2 - y1 + 1)
    order = np.argsort(-scores, kind="stable")
    keep: list[int] = []
    while order.size:
        i = int(order[0])
        keep.append(i)
        rest = order[1:]
        w = np.maximum(0.0, np.minimum(x2[i], x2[rest]) - np.maximum(x1[i], x1[rest]) + 1)
        h = np.maximum(0.0, np.minimum(y2[i], y2[rest]) - np.maximum(y1[i], y1[rest]) + 1)
        inter = w * h
        iou = inter / (areas[i] + areas[rest] - inter)
        order = rest[iou <= iou_threshold]
    return keep
