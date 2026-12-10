"""Download the public-domain sample portraits listed in eval/samples.json into eval/samples/.

Owner: builder B. Usage (from v2/): uv run --project face/python python scripts/fetch-samples.py

Every original is pinned by SHA-256 (a mismatch is deleted and the script fails). Each original is
then shrunk to fit 640x640 (cv2.INTER_AREA, kiosk-camera scale) and written as PNG:
  eval/samples/gallery/<person>/<n>.png   first `galleryPerPerson` images of people with more
  eval/samples/probes/<person>/<n>.png    the rest (people with too few images are impostors only)
eval/samples/ is gitignored: face images never enter git.
"""
from __future__ import annotations

import hashlib
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

import cv2

ROOT = Path(__file__).resolve().parent.parent
MANIFEST = ROOT / "eval" / "samples.json"
OUT = ROOT / "eval" / "samples"
UA = {"User-Agent": "fwg-sample-fetch/1.0 (public-domain test images)"}


def fetch(url: str) -> bytes:
    for attempt in range(8):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code not in (429, 500, 502, 503, 504) or attempt == 7:
                raise
            wait = int(e.headers.get("Retry-After") or 0) or 15 * (attempt + 1)
            print(f"  HTTP {e.code}; retrying in {wait}s", flush=True)
            time.sleep(wait)
    raise AssertionError("unreachable")


def main() -> int:
    doc = json.loads(MANIFEST.read_text())
    size, per = doc["maxSide"], doc["galleryPerPerson"]
    orig = OUT / "orig"
    orig.mkdir(parents=True, exist_ok=True)
    counts: dict[str, int] = {}
    for s in doc["samples"]:
        counts[s["person"]] = counts.get(s["person"], 0) + 1
    seen: dict[str, int] = {}
    for s in doc["samples"]:
        target = orig / s["file"]
        if not target.exists() or hashlib.sha256(target.read_bytes()).hexdigest() != s["sha256"]:
            print(f"fetch {s['title']}", flush=True)
            data = fetch(s["url"])
            digest = hashlib.sha256(data).hexdigest()
            if digest != s["sha256"]:
                print(f"SHA-256 mismatch for {s['url']}: {digest}", file=sys.stderr)
                target.unlink(missing_ok=True)
                return 1
            target.write_bytes(data)
            time.sleep(doc.get("politeDelaySeconds", 5))
        n = seen.get(s["person"], 0)
        seen[s["person"]] = n + 1
        role = "gallery" if counts[s["person"]] > per and n < per else "probes"
        dest = OUT / role / s["person"] / f"{n}.png"
        img = cv2.imread(str(target), cv2.IMREAD_COLOR)
        if img is None:
            print(f"cannot decode {target}", file=sys.stderr)
            return 1
        f = min(1.0, size / max(img.shape[:2]))
        if f < 1:
            img = cv2.resize(img, (round(img.shape[1] * f), round(img.shape[0] * f)), interpolation=cv2.INTER_AREA)
        dest.parent.mkdir(parents=True, exist_ok=True)
        cv2.imwrite(str(dest), img)
    print(f"ok: {len(doc['samples'])} images in {OUT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
