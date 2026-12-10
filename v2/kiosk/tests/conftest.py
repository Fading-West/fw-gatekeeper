import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parent))

from fake_server import TOKEN, FakeConvex  # noqa: E402
from fwg_kiosk.api import Api  # noqa: E402
from fwg_kiosk.store import Store  # noqa: E402


class Clock:
    def __init__(self, t: float = 1000.0):
        self.t = t

    def __call__(self) -> float:
        return self.t

    def sleep(self, dt: float) -> None:
        self.t += dt


class WallMs:
    def __init__(self, ms: int = 1_765_390_000_000):
        self.ms = ms

    def __call__(self) -> int:
        return self.ms


def unit(seed: int, dim: int = 512) -> np.ndarray:
    v = np.random.default_rng(seed).standard_normal(dim)
    return (v / np.linalg.norm(v)).astype("<f4")


@pytest.fixture
def wall():
    return WallMs()


@pytest.fixture
def store(tmp_path, wall):
    return Store(tmp_path / "k.db", clock_ms=wall)


@pytest.fixture
def fake():
    f = FakeConvex()
    f.url = f.start()
    yield f
    f.stop()


@pytest.fixture
def api(fake):
    return Api(fake.url, lambda: TOKEN)
