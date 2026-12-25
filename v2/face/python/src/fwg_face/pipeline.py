"""FacePipeline: SCRFD detect -> quality gate -> 5-point align -> MobileFaceNet embed (CONTRACT.md 7)."""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Sequence

import numpy as np

# ONNX Runtime's official builds report usage to Microsoft by default, starting as soon as the library loads, so this
# has to come before the import. It is set here, not in the systemd unit: update.sh does not replace an installed unit.
os.environ["ORT_DISABLE_TELEMETRY"] = "1"
import onnxruntime as ort  # noqa: E402

from . import align as _align
from . import detect as _detect
from .constants import load_constants
from .detect import Detection
from .models import ensure_model
from .quality import QualityIssue, l2normalize, primary_face, quality_issue


@dataclass(frozen=True)
class FrameAnalysis:
    issue: QualityIssue | None
    detection: Detection | None  # primary (largest) face; None only for no_face
    embedding: np.ndarray | None  # (512,) float32, L2-normalized; None whenever issue is set


class FacePipeline:
    """Loads (and verifies) both models once; every method is safe to call per frame."""

    def __init__(self, model_dir: Path, *, download: bool = True,
                 providers: Sequence[str] = ("CPUExecutionProvider",)) -> None:
        C = load_constants()
        self.C = C
        self.model_version: str = C["face"]["modelVersion"]
        self._det_cfg = C["face"]["detector"]
        self._rec_cfg = C["face"]["recognizer"]
        self._template = np.asarray(C["face"]["alignment"]["template"], dtype=np.float64)
        self._size = tuple(C["face"]["alignment"]["size"])
        self._border = int(C["face"]["alignment"]["borderValue"])
        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        # Idle worker threads sleep instead of busy-waiting for the next run. Spinning is ONNX Runtime's default; it
        # keeps every core busy between runs and has no effect on the results.
        opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
        det_path = ensure_model(self._det_cfg, Path(model_dir), download=download)
        rec_path = ensure_model(self._rec_cfg, Path(model_dir), download=download)
        self._det = ort.InferenceSession(str(det_path), opts, providers=list(providers))
        self._rec = ort.InferenceSession(str(rec_path), opts, providers=list(providers))

    def detect(self, frame_bgr: np.ndarray) -> list[Detection]:
        blob, scale = _detect.preprocess(frame_bgr, self._det_cfg)
        outputs = self._det.run(None, {self._det_cfg["inputName"]: blob})
        return _detect.decode(outputs, scale, self._det_cfg)

    def align(self, frame_bgr: np.ndarray, det: Detection) -> np.ndarray:
        m = _align.similarity_transform(det.landmarks, self._template)
        return _align.warp(frame_bgr, m, self._size, self._border)

    def embed_aligned(self, face_bgr_112: np.ndarray) -> np.ndarray:
        return self.embed_batch([face_bgr_112])[0]

    def embed_batch(self, faces_bgr_112: Sequence[np.ndarray]) -> np.ndarray:
        """(N,112,112,3) BGR uint8 -> (N,512) float32 L2-normalized rows."""
        rgb = np.stack([f[:, :, ::-1] for f in faces_bgr_112]).astype(np.float32)
        blob = ((rgb - self._rec_cfg["mean"]) / self._rec_cfg["std"]).transpose(0, 3, 1, 2)
        out = self._rec.run(None, {self._rec_cfg["inputName"]: np.ascontiguousarray(blob)})[0]
        return np.stack([l2normalize(v) for v in out])

    def analyze(self, frame_bgr: np.ndarray) -> FrameAnalysis:
        dets = self.detect(frame_bgr)
        primary = primary_face(dets)
        issue = quality_issue([d.box for d in dets])
        if issue is not None:
            return FrameAnalysis(issue, primary, None)
        assert primary is not None
        return FrameAnalysis(None, primary, self.embed_aligned(self.align(frame_bgr, primary)))
