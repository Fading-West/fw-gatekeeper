"""Offline first-install checks. No camera access, credential output or network requests."""
import hashlib
import json
from pathlib import Path
import re
import sys
import tomllib


def check(config, pins):
    if config.get("face_authorized") is not True:
        raise ValueError("Recognition disabled. Confirm model rights and site approval before installation.")
    if config.get("face", "fwg_face") != "fwg_face" or config.get("assume_ntp_synced", False):
        raise ValueError("A release requires the real pipeline and system time synchronization.")
    if not re.fullmatch(r"https://[a-z0-9-]+\.convex\.site/?", config.get("server_url", "")):
        raise ValueError("Set the approved HTTPS Convex site URL.")
    if config.get("ui_port", 5555) != 5555:
        raise ValueError("The installer checks the local kiosk on port 5555.")
    token = Path(config["credential_file"])
    if token.is_symlink() or not token.is_file() or token.stat().st_mode & 0o077:
        raise ValueError("Provision a private device credential file with mode 0600.")
    if not re.fullmatch(r"gkd2_[a-zA-Z0-9_-]{43}", token.read_text().strip()):
        raise ValueError("Issue this device a valid kiosk credential.")
    for role in ("detector", "recognizer"):
        pin = pins[role]
        path = Path(config["model_dir"]) / pin["file"]
        if path.is_symlink() or not path.is_file() or path.stat().st_size != pin["bytes"]:
            raise ValueError(f"Missing or incomplete authorized model file {path.name}.")
        with path.open("rb") as f:
            if hashlib.file_digest(f, "sha256").hexdigest() != pin["sha256"]:
                raise ValueError(f"Wrong SHA-256 for {path.name}.")


if __name__ == "__main__":
    try:
        config = tomllib.loads(Path(sys.argv[1]).read_text())
        pins = json.loads((Path(__file__).resolve().parents[2] / "spec/constants.json").read_text())
        check(config, pins["face"])
    except (ValueError, OSError, KeyError, TypeError) as e:
        sys.exit(f"Setup stopped before service activation. {e}")
