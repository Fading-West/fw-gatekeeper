"""deploy/update.sh and build-release.sh in a temp dir with fake systemctl, uv and curl (/healthz)."""

import os
import subprocess
import tarfile
from pathlib import Path

import pytest

DEPLOY = Path(__file__).resolve().parents[1] / "deploy"

FAKES = {
    "systemctl": 'echo "systemctl $* -> $(basename "$(readlink "$FWG_ROOT/current")")" >> "$LOG";'
                 ' [ ! -e "$FWG_ROOT/current/RESTART_FAIL" ]',
    "uv": 'echo "uv $* in $(basename "$(dirname "$PWD")")" >> "$LOG"; [ ! -e ../UV_FAIL ]',
    # /healthz answers ok only when the running (current) release carries a HEALTHY marker
    "curl": '[ -e "$FWG_ROOT/current/HEALTHY" ] && echo \'{"ok": true, "version": "x", "state": "Idle"}\'',
}


@pytest.fixture
def env(tmp_path):
    bin_ = tmp_path / "bin"
    bin_.mkdir()
    for name, body in FAKES.items():
        (bin_ / name).write_text(f"#!/usr/bin/env bash\n{body}\n")
        (bin_ / name).chmod(0o755)
    return {**os.environ, "PATH": f"{bin_}:{os.environ['PATH']}", "FWG_ROOT": str(tmp_path / "opt"),
            "LOG": str(tmp_path / "log"), "HEALTH_TIMEOUT": "2", "HEALTH_INTERVAL": "0.1"}


def release(tmp_path, version, healthy=True, uv_fail=False, restart_fail=False) -> Path:
    src = tmp_path / "src" / f"fwg-kiosk-{version}"
    (src / "kiosk").mkdir(parents=True)
    (src / "kiosk" / "pyproject.toml").write_text("")
    if healthy:
        (src / "HEALTHY").write_text("")
    if uv_fail:
        (src / "UV_FAIL").write_text("")
    if restart_fail:
        (src / "RESTART_FAIL").write_text("")
    tgz = tmp_path / f"fwg-kiosk-{version}.tar.gz"
    with tarfile.open(tgz, "w:gz") as t:
        t.add(src, arcname=src.name)
    subprocess.run(f"sha256sum {tgz.name} > {tgz.name}.sha256", shell=True, cwd=tmp_path, check=True)
    return tgz


def update(env, tgz):
    return subprocess.run([str(DEPLOY / "update.sh"), str(tgz)], env=env, capture_output=True, text=True)


def current(env) -> str:
    return Path(os.readlink(Path(env["FWG_ROOT"]) / "current")).name


def log(env) -> list[str]:
    return Path(env["LOG"]).read_text().splitlines()


def test_update_success_switches_symlink_and_restarts(tmp_path, env):
    assert update(env, release(tmp_path, "2.0.0")).returncode == 0
    assert current(env) == "2.0.0"
    r = update(env, release(tmp_path, "2.0.1"))
    assert r.returncode == 0, r.stderr
    assert current(env) == "2.0.1"
    assert log(env)[-2:] == ["uv sync --frozen --no-dev in 2.0.1", "systemctl restart fwg-kiosk -> 2.0.1"]
    assert sorted(p.name for p in (Path(env["FWG_ROOT"]) / "releases").iterdir()) == ["2.0.0", "2.0.1"]


def test_update_rolls_back_when_healthz_fails(tmp_path, env):
    update(env, release(tmp_path, "2.0.0"))
    r = update(env, release(tmp_path, "2.0.1", healthy=False))
    assert r.returncode == 1 and "rolling back to 2.0.0" in r.stderr
    assert current(env) == "2.0.0"
    assert log(env)[-2:] == ["systemctl restart fwg-kiosk -> 2.0.1", "systemctl restart fwg-kiosk -> 2.0.0"]


def test_update_rolls_back_when_restart_fails(tmp_path, env):
    update(env, release(tmp_path, "2.0.0"))
    r = update(env, release(tmp_path, "2.0.1", restart_fail=True))
    assert r.returncode == 1 and "rolling back to 2.0.0" in r.stderr
    assert current(env) == "2.0.0"
    assert log(env)[-2:] == ["systemctl restart fwg-kiosk -> 2.0.1", "systemctl restart fwg-kiosk -> 2.0.0"]


def test_bad_checksum_or_failed_install_changes_nothing(tmp_path, env):
    update(env, release(tmp_path, "2.0.0"))
    tgz = release(tmp_path, "2.0.1")
    tgz.with_name(tgz.name + ".sha256").write_text("0" * 64 + f"  {tgz.name}\n")
    r = update(env, tgz)
    assert r.returncode == 1 and "checksum mismatch" in r.stderr and current(env) == "2.0.0"
    r = update(env, release(tmp_path, "2.0.2", uv_fail=True))
    assert r.returncode == 1 and "dependency install failed" in r.stderr and current(env) == "2.0.0"
    assert not (Path(env["FWG_ROOT"]) / "releases" / "2.0.2").exists()
    assert sum("systemctl" in line for line in log(env)) == 1  # only the first install restarted


def test_keeps_last_three_releases(tmp_path, env):
    for v in ("2.0.0", "2.0.1", "2.0.2", "2.0.3", "2.0.4"):
        assert update(env, release(tmp_path, v)).returncode == 0
    assert sorted(p.name for p in (Path(env["FWG_ROOT"]) / "releases").iterdir()) == ["2.0.2", "2.0.3", "2.0.4"]


def test_build_release_contents(tmp_path):
    r = subprocess.run([str(DEPLOY / "build-release.sh"), "9.9.9", str(tmp_path)], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    tgz = tmp_path / "fwg-kiosk-9.9.9.tar.gz"
    subprocess.run(["sha256sum", "-c", "--status", tgz.name + ".sha256"], cwd=tmp_path, check=True)
    names = tarfile.open(tgz).getnames()
    for need in ("kiosk/src/fwg_kiosk/app.py", "kiosk/uv.lock", "kiosk/pyproject.toml",
                 "face/python/pyproject.toml", "spec/constants.json", "kiosk/deploy/update.sh"):
        assert f"fwg-kiosk-9.9.9/{need}" in names
    assert not [n for n in names if "/.venv" in n or "/tests/" in n or "__pycache__" in n]
    assert not [n for n in names if n.endswith((".onnx", ".db", "/credential", "fake_face.py", "dev-config.toml"))]
    with tarfile.open(tgz) as archive:
        assert b'__version__ = "9.9.9"' in archive.extractfile("fwg-kiosk-9.9.9/kiosk/src/fwg_kiosk/__init__.py").read()
        assert "fwg-kiosk-9.9.9/kiosk/deploy/preflight.py" in names


def test_failed_first_install_stops_and_can_retry(tmp_path, env):
    r = update(env, release(tmp_path, "2.0.0", healthy=False))
    assert r.returncode == 1 and "no previous release" in r.stderr
    assert not (Path(env["FWG_ROOT"]) / "current").is_symlink()
    assert "systemctl stop fwg-kiosk" in log(env)[-1]
    assert update(env, release(tmp_path / "retry", "2.0.0")).returncode == 0


def test_kiosk_service_never_writes_core_dumps():
    """A crash must not put a held supervisor PIN or face data on disk (review P3-7)."""
    unit = (DEPLOY / "fwg-kiosk.service").read_text().splitlines()
    assert "LimitCORE=0" in unit and unit.index("LimitCORE=0") > unit.index("[Service]")
