"""Only synthetic local files and test doubles. No device or hosted service."""
import hashlib
from pathlib import Path
import runpy
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from fwg_kiosk.app import Kiosk
from fwg_kiosk.config import Config
from fwg_kiosk.face import load_face

check = runpy.run_path(str(Path(__file__).resolve().parents[1] / "deploy/preflight.py"))["check"]


def test_disabled_before_camera_or_storage(tmp_path):
    cfg = Config(data_dir=str(tmp_path / "unused"))
    with pytest.raises(ValueError, match="Recognition disabled"):
        Kiosk(cfg)
    assert not Path(cfg.data_dir).exists()
    with pytest.raises(ValueError, match="Recognition disabled"):
        check({}, {})


def test_runtime_never_fetches(monkeypatch, tmp_path):
    import sys
    factory = Mock(side_effect=FileNotFoundError)
    monkeypatch.setitem(sys.modules, "fwg_face", SimpleNamespace(FacePipeline=factory))
    with pytest.raises(FileNotFoundError):
        load_face("fwg_face", str(tmp_path))
    factory.assert_called_once_with(tmp_path, download=False)


def test_offline_check(tmp_path):
    token = tmp_path / "credential"
    token.write_text("gkd2_" + "A" * 43)
    token.chmod(0o600)
    cfg = dict(server_url="https://synthetic-123.convex.site", face_authorized=True,
               model_dir=str(tmp_path), credential_file=str(token))
    pins = {}
    for role in ("detector", "recognizer"):
        data = role.encode()
        pins[role] = dict(file=role, sha256=hashlib.sha256(data).hexdigest(), bytes=len(data))
        (tmp_path / role).write_bytes(data)
    check(cfg, pins)
    with pytest.raises(ValueError, match="HTTPS"):
        check({**cfg, "server_url": "http://127.0.0.1:3211"}, pins)
    token.chmod(0o644)
    with pytest.raises(ValueError, match="private"):
        check(cfg, pins)
    token.chmod(0o600)
    for role in pins:
        path = tmp_path / role
        path.write_bytes(b"x" * len(role))
        with pytest.raises(ValueError, match="SHA-256"):
            check(cfg, pins)
        assert path.is_file()
        path.unlink()
        with pytest.raises(ValueError, match="Missing"):
            check(cfg, pins)
        path.write_bytes(role.encode())
