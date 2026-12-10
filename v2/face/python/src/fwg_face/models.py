"""Pinned model files: download if missing, verify SHA-256, delete a mismatching file (CONTRACT.md 7.1)."""
from __future__ import annotations

import hashlib
import os
import urllib.request
from pathlib import Path
from typing import Any


class ModelDigestMismatch(RuntimeError):
    """A model file did not match its pinned SHA-256. The file has been deleted."""

    code = "MODEL_DIGEST_MISMATCH"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _download(url: str, target: Path) -> None:
    part = target.with_name(target.name + ".part")
    req = urllib.request.Request(url, headers={"User-Agent": "fwg-face/2"})
    with urllib.request.urlopen(req, timeout=120) as r, open(part, "wb") as f:
        while chunk := r.read(1 << 20):
            f.write(chunk)
    os.replace(part, target)


def ensure_model(spec: dict[str, Any], model_dir: Path, *, download: bool = True) -> Path:
    """Return the verified path of `spec["file"]` in model_dir.

    A missing file is downloaded from `spec["url"]` when `download` is true. A file whose digest is
    not `spec["sha256"]` is deleted and ModelDigestMismatch raised (a retry then re-downloads it).
    """
    model_dir = Path(model_dir)
    target = model_dir / spec["file"]
    if not target.exists():
        if not download:
            raise FileNotFoundError(f"model missing: {target}")
        model_dir.mkdir(parents=True, exist_ok=True)
        _download(spec["url"], target)
    digest = sha256_file(target)
    if digest != spec["sha256"]:
        target.unlink(missing_ok=True)
        raise ModelDigestMismatch(f"MODEL_DIGEST_MISMATCH {spec['file']}: {digest}")
    return target
