import cv2
import numpy as np
import pytest

from conftest import Clock
from fwg_kiosk.camera import FileCamera, OpenCVCamera, open_camera


class FakeCap:
    def __init__(self, frames):
        self.frames, self.released = list(frames), False

    def set(self, *a):
        return True

    def isOpened(self):
        return True

    def read(self):
        f = self.frames.pop(0) if self.frames else None
        return (f is not None), f

    def release(self):
        self.released = True


def test_opencv_camera_recovers_with_backoff_and_bumps_generation():
    img = np.full((4, 4, 3), 7, np.uint8)
    clock = Clock()
    caps = [FakeCap([img, None]), FakeCap([img])]
    opened = []

    def opener(dev):
        if not caps:
            raise RuntimeError("unplugged")
        opened.append(caps.pop(0))
        return opened[-1]

    cam = OpenCVCamera(0, clock=clock, opener=opener)
    f1 = cam.read()
    assert f1.generation == 1 and cam.ok
    assert cam.read() is None and not cam.ok and opened[0].released  # read failure: handle dropped
    assert cam.read() is None and len(opened) == 1  # waiting out the backoff
    clock.sleep(1.0)
    f2 = cam.read()
    assert f2.generation == 2 and cam.ok  # new generation: old results are dropped
    assert cam.read() is None
    clock.sleep(1.0)
    assert cam.read() is None and not cam.ok  # opener raises; backoff grows
    clock.sleep(1.9)
    assert cam.read() is None and cam.retry_at > clock()


def test_file_camera_still_image_paced(tmp_path):
    path = tmp_path / "face.png"
    cv2.imwrite(str(path), np.full((48, 64, 3), 99, np.uint8))
    clock = Clock()
    cam = FileCamera(str(path), still=True, clock=clock, sleep=clock.sleep, fps=10)
    a, b = cam.read(), cam.read()
    assert a.bgr.shape == (48, 64, 3) and a.generation == b.generation == 1
    assert b.ts_mono - a.ts_mono == pytest.approx(0.1)


def test_file_camera_video_loops(tmp_path):
    path = str(tmp_path / "clip.avi")
    w = cv2.VideoWriter(path, cv2.VideoWriter_fourcc(*"MJPG"), 5, (32, 32))
    for i in range(3):
        w.write(np.full((32, 32, 3), i * 80, np.uint8))
    w.release()
    clock = Clock()
    cam = FileCamera(path, still=False, clock=clock, sleep=clock.sleep)
    assert all(cam.read() is not None for _ in range(7))  # past the end: loops


def test_open_camera_specs(tmp_path):
    assert isinstance(open_camera("v4l2:0"), OpenCVCamera)
    with pytest.raises(FileNotFoundError):
        open_camera(f"image:{tmp_path}/missing.png")
    with pytest.raises(ValueError):
        open_camera("rtsp://x")
