import os
from pathlib import Path

import pytest

from fwg_face.constants import V2_ROOT, load_constants

C = load_constants()
FIXTURES = V2_ROOT / "spec" / "fixtures" / "face"
SAMPLES = Path(os.environ.get("FWG_SAMPLES_DIR") or V2_ROOT / "eval" / "samples")
MODEL_DIR = Path(os.environ.get("FWG_MODEL_DIR") or V2_ROOT / "web" / "public" / "models")


def models_present() -> bool:
    return all((MODEL_DIR / C["face"][k]["file"]).exists() for k in ("detector", "recognizer"))


@pytest.fixture(scope="session")
def pipe():
    if not models_present():
        pytest.skip(f"face models not in {MODEL_DIR}: run `npm run models:fetch` in v2/")
    from fwg_face import FacePipeline

    return FacePipeline(MODEL_DIR, download=False)


@pytest.fixture(scope="session")
def samples() -> Path:
    if not (SAMPLES / "gallery").is_dir():
        pytest.skip(f"no samples in {SAMPLES}: run `uv run --project face/python python scripts/fetch-samples.py` in v2/")
    return SAMPLES
