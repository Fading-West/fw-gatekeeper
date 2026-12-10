import hashlib

import pytest

from fwg_face import ModelDigestMismatch
from fwg_face.models import ensure_model


def spec_for(content: bytes, url: str = "file:///nonexistent") -> dict:
    return {"file": "m.onnx", "url": url, "sha256": hashlib.sha256(content).hexdigest()}


def test_matching_file_is_returned(tmp_path):
    (tmp_path / "m.onnx").write_bytes(b"good")
    assert ensure_model(spec_for(b"good"), tmp_path) == tmp_path / "m.onnx"


def test_corrupt_file_is_deleted_and_reported(tmp_path):
    (tmp_path / "m.onnx").write_bytes(b"tampered")
    with pytest.raises(ModelDigestMismatch, match="MODEL_DIGEST_MISMATCH m.onnx"):
        ensure_model(spec_for(b"good"), tmp_path)
    assert not (tmp_path / "m.onnx").exists()
    assert ModelDigestMismatch.code == "MODEL_DIGEST_MISMATCH"


def test_missing_file_without_download_fails(tmp_path):
    with pytest.raises(FileNotFoundError):
        ensure_model(spec_for(b"good"), tmp_path, download=False)


def test_missing_file_is_downloaded_then_verified(tmp_path):
    src = tmp_path / "src.bin"
    src.write_bytes(b"good")
    models = tmp_path / "models"
    assert ensure_model(spec_for(b"good", src.as_uri()), models).read_bytes() == b"good"
    assert not list(models.glob("*.part"))


def test_download_with_wrong_digest_is_deleted(tmp_path):
    src = tmp_path / "src.bin"
    src.write_bytes(b"evil")
    with pytest.raises(ModelDigestMismatch):
        ensure_model(spec_for(b"good", src.as_uri()), tmp_path / "models")
    assert not (tmp_path / "models" / "m.onnx").exists()


def test_pipeline_refuses_a_corrupt_pinned_model(tmp_path):
    from fwg_face import FacePipeline
    from fwg_face.constants import load_constants

    C = load_constants()
    (tmp_path / C["face"]["detector"]["file"]).write_bytes(b"not a model")
    with pytest.raises(ModelDigestMismatch):
        FacePipeline(tmp_path, download=False)
    assert not (tmp_path / C["face"]["detector"]["file"]).exists()
