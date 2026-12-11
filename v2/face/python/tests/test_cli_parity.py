"""The parity reference must address one RGB sidecar per input."""

import argparse
import hashlib
import json
from types import SimpleNamespace

import cv2
import numpy as np
import pytest

from fwg_face.cli import cmd_parity


class FakePipeline:
    model_version = "test-model"

    def analyze(self, img):
        return SimpleNamespace(issue=None, detection=None, embedding=[float(img[0, 0, 0])])


@pytest.mark.parametrize("prefix_parent", [False, True])
def test_duplicate_case_names_cannot_overwrite_parity_sidecars(tmp_path, prefix_parent):
    paths = [tmp_path / "gallery" / "ada" / "1.png", tmp_path / "probes" / "ada" / "1.png"]
    for i, path in enumerate(paths):
        path.parent.mkdir(parents=True)
        assert cv2.imwrite(str(path), np.full((2, 2, 3), i + 1, dtype=np.uint8))
    reference = tmp_path / "parity.json"
    rgb = tmp_path / "rgb"
    args = argparse.Namespace(
        out=str(reference), rgb_dir=str(rgb), prefix_parent=prefix_parent, images=[str(p) for p in paths]
    )

    with pytest.raises(SystemExit, match="duplicate parity case name"):
        cmd_parity(FakePipeline(), args)
    assert not reference.exists()
    assert not rgb.exists()


def test_unique_case_names_keep_their_own_pixels(tmp_path):
    paths = [tmp_path / "ada" / "1.png", tmp_path / "bea" / "1.png"]
    for i, path in enumerate(paths):
        path.parent.mkdir()
        assert cv2.imwrite(str(path), np.full((2, 2, 3), i + 1, dtype=np.uint8))
    reference = tmp_path / "parity.json"
    rgb = tmp_path / "rgb"
    args = argparse.Namespace(
        out=str(reference), rgb_dir=str(rgb), prefix_parent=True, images=[str(p) for p in paths]
    )

    assert cmd_parity(FakePipeline(), args) == 0
    cases = json.loads(reference.read_text())["cases"]
    assert [case["name"] for case in cases] == ["ada-1", "bea-1"]
    for i, case in enumerate(cases):
        data = (rgb / f"{case['name']}.rgb").read_bytes()
        assert data == bytes([i + 1] * 12)
        assert hashlib.sha256(data).hexdigest() == case["rgbSha256"]
