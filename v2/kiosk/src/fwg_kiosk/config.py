"""Config file (`config.toml`) and shared constants (`spec/constants.json`)."""

from __future__ import annotations

import json
import os
import tomllib
from dataclasses import dataclass, field
from functools import cache
from pathlib import Path


@cache
def constants(path: str | None = None) -> dict:
    """Same resolution as `fwg_face.load_constants`: FWG_CONSTANTS env, else the nearest
    `spec/constants.json` above this package (v2/ in the repo, the release root on a Pi)."""
    found = path or os.environ.get("FWG_CONSTANTS")
    if not found:
        for parent in Path(__file__).resolve().parents:
            if (parent / "spec" / "constants.json").is_file():
                found = str(parent / "spec" / "constants.json")
                break
    if not found:
        raise FileNotFoundError("spec/constants.json not found; set FWG_CONSTANTS")
    return json.loads(Path(found).read_text())


@dataclass
class Config:
    server_url: str = "http://127.0.0.1:3211"
    credential_file: str = "/etc/fwg-kiosk/credential"
    data_dir: str = "/var/lib/fwg-kiosk"
    model_dir: str = "/var/lib/fwg-kiosk/models"
    camera: str = "v4l2:0"
    camera_size: list[int] = field(default_factory=lambda: [640, 480])
    ui_port: int = 5555
    # "fwg_face" (real models) or "module:callable" returning a face kit (see face.py).
    face: str = "fwg_face"
    face_authorized: bool = False  # explicit per-device approval for the deployed model pins
    # Without `timedatectl` (dev laptops) the kiosk cannot prove NTP sync; set true there.
    assume_ntp_synced: bool = False
    sync_interval_s: float | None = None  # default: kioskProtocol.syncIntervalSeconds

    @property
    def credential(self) -> str:
        return Path(self.credential_file).read_text().strip()


def load_config(path: str | os.PathLike) -> Config:
    data = tomllib.loads(Path(path).read_text())
    known = set(Config.__dataclass_fields__)
    unknown = sorted(set(data) - known)
    if unknown:
        raise ValueError(f"unknown config keys: {', '.join(unknown)}")
    return Config(**data)
