"""Read spec/constants.json (the single source for every shared number). CONTRACT.md section 3."""
from __future__ import annotations

import json
import os
from functools import lru_cache
from pathlib import Path
from typing import Any

# src/fwg_face/constants.py -> v2/
V2_ROOT = Path(__file__).resolve().parents[4]


def default_path() -> Path:
    env = os.environ.get("FWG_CONSTANTS")
    return Path(env) if env else V2_ROOT / "spec" / "constants.json"


@lru_cache(maxsize=8)
def _load(path: str) -> dict[str, Any]:
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def load_constants(path: str | None = None) -> dict[str, Any]:
    """FWG_CONSTANTS env, else <repo>/v2/spec/constants.json. Cached; treat the result as read-only."""
    return _load(str(path or default_path()))


load = load_constants
