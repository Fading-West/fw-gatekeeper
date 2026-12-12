"""The parity reference must address one RGB sidecar per input."""

import hashlib
import json
from types import SimpleNamespace

import cv2
import numpy as np
import pytest

from fwg_face import cli


class FakePipeline:
    model_version = "test-model"

    def analyze(self, img):
        return SimpleNamespace(issue=None, detection=None, embedding=[float(img[0, 0, 0])])


@pytest.mark.parametrize("prefix_parent", [False, True])
def test_duplicate_case_names_are_rejected_before_model_loading(tmp_path, prefix_parent, monkeypatch):
    paths = [tmp_path / "gallery" / "ada" / "1.png", tmp_path / "probes" / "ada" / "1.png"]
    reference = tmp_path / "parity.json"
    rgb = tmp_path / "rgb"
    flags = ["--prefix-parent"] if prefix_parent else []

    def unexpected_model_load(_model_dir):
        pytest.fail("duplicate inputs initialized the face pipeline")

    monkeypatch.setattr(cli, "FacePipeline", unexpected_model_load)
    with pytest.raises(SystemExit, match="duplicate parity case name") as exc:
        cli.main(["parity", "--out", str(reference), "--rgb-dir", str(rgb), *flags, *map(str, paths)])
    assert all(str(path) in str(exc.value) for path in paths)
    assert not reference.exists()
    assert not rgb.exists()


def test_unique_case_names_keep_their_own_pixels(tmp_path, monkeypatch):
    paths = [tmp_path / "ada" / "1.png", tmp_path / "bea" / "1.png"]
    for i, path in enumerate(paths):
        path.parent.mkdir()
        assert cv2.imwrite(str(path), np.full((2, 2, 3), i + 1, dtype=np.uint8))
    reference = tmp_path / "parity.json"
    rgb = tmp_path / "rgb"
    monkeypatch.setattr(cli, "FacePipeline", lambda _model_dir: FakePipeline())
    with pytest.raises(SystemExit) as exc:
        cli.main(["parity", "--out", str(reference), "--rgb-dir", str(rgb), "--prefix-parent", *map(str, paths)])
    assert exc.value.code == 0
    cases = json.loads(reference.read_text())["cases"]
    assert [case["name"] for case in cases] == ["ada-1", "bea-1"]
    for i, case in enumerate(cases):
        data = (rgb / f"{case['name']}.rgb").read_bytes()
        assert data == bytes([i + 1] * 12)
        assert hashlib.sha256(data).hexdigest() == case["rgbSha256"]
