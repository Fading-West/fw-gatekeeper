"""Camera sources: `v4l2:<index|/dev/path>` (OpenCV, self-recovering) and simulators
`image:<path>` (a still) / `file:<path>` (a looping video). Frames live in memory only."""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Callable, Protocol

import numpy as np

from .store import wall_ms


@dataclass(frozen=True)
class Frame:
    bgr: np.ndarray
    ts_mono: float
    wall_ms: int
    generation: int  # bumps on every (re)open; results from an older generation are dropped


class Camera(Protocol):
    ok: bool
    generation: int

    def read(self) -> Frame | None: ...
    def close(self) -> None: ...


class OpenCVCamera:
    """Reopens a failed device with backoff (1 s doubling to 30 s); never reuses a failed handle."""

    def __init__(self, device: int | str, size=(640, 480), clock: Callable[[], float] = time.monotonic,
                 opener: Callable | None = None):
        import cv2
        self.device, self.size, self.clock = device, size, clock
        self.opener = opener or (lambda d: cv2.VideoCapture(d, cv2.CAP_V4L2))
        self.cap, self.ok, self.generation = None, False, 0
        self.retry_at, self.backoff = 0.0, 1.0

    def _fail(self) -> None:
        if self.cap is not None:
            try:
                self.cap.release()
            except Exception:
                pass
        self.cap, self.ok = None, False
        self.retry_at = self.clock() + self.backoff
        self.backoff = min(self.backoff * 2, 30.0)

    def read(self) -> Frame | None:
        import cv2
        if self.cap is None:
            if self.clock() < self.retry_at:
                return None
            try:
                self.cap = self.opener(self.device)
                self.cap.set(cv2.CAP_PROP_FRAME_WIDTH, self.size[0])
                self.cap.set(cv2.CAP_PROP_FRAME_HEIGHT, self.size[1])
                if not self.cap.isOpened():
                    raise RuntimeError("camera did not open")
            except Exception:
                self._fail()
                return None
            self.generation += 1
        try:
            ok, img = self.cap.read()
        except Exception:
            ok, img = False, None
        if not ok or img is None:
            self._fail()
            return None
        self.ok, self.backoff = True, 1.0
        return Frame(img, self.clock(), wall_ms(), self.generation)

    def close(self) -> None:
        if self.cap is not None:
            self.cap.release()
        self.cap = None


class FileCamera:
    """Simulator: a still image or a video, looped and paced at its fps."""

    def __init__(self, path: str, still: bool, clock: Callable[[], float] = time.monotonic,
                 sleep: Callable[[float], None] = time.sleep, fps: float = 10.0):
        import cv2
        self.clock, self.sleep, self.still = clock, sleep, still
        self.ok, self.generation, self.next_at = True, 1, 0.0
        if still:
            self.image = cv2.imread(path)
            if self.image is None:
                raise FileNotFoundError(f"cannot read image {path}")
        else:
            self.cap = cv2.VideoCapture(path)
            if not self.cap.isOpened():
                raise FileNotFoundError(f"cannot open video {path}")
            fps = self.cap.get(cv2.CAP_PROP_FPS) or fps
        self.period = 1.0 / fps

    def read(self) -> Frame | None:
        import cv2
        wait = self.next_at - self.clock()
        if wait > 0:
            self.sleep(wait)
        self.next_at = max(self.next_at, self.clock()) + self.period
        if self.still:
            img = self.image.copy()
        else:
            ok, img = self.cap.read()
            if not ok:
                self.cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                ok, img = self.cap.read()
            if not ok:
                return None
        return Frame(img, self.clock(), wall_ms(), self.generation)

    def close(self) -> None:
        if not self.still:
            self.cap.release()


def open_camera(spec: str, size=(640, 480)) -> Camera:
    kind, _, arg = spec.partition(":")
    if kind == "v4l2":
        return OpenCVCamera(int(arg) if arg.isdigit() else arg, tuple(size))
    if kind in ("image", "file"):
        return FileCamera(arg, still=kind == "image")
    raise ValueError(f"camera must be v4l2:<n>, image:<path> or file:<path>, not {spec!r}")
