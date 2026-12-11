"""`fwg-face` CLI: embed / enroll / parity (CONTRACT.md 7.7, 7.9).

Model dir: --model-dir, else FWG_MODEL_DIR, else v2/web/public/models (where `npm run models:fetch`
puts them). Missing models are downloaded and SHA-256 verified.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from .constants import V2_ROOT
from .pipeline import FacePipeline
from .quality import consistency_gate, mean_template


def default_model_dir() -> Path:
    return Path(os.environ.get("FWG_MODEL_DIR") or V2_ROOT / "web" / "public" / "models")


def read_bgr(path: str) -> np.ndarray:
    img = cv2.imread(path, cv2.IMREAD_COLOR)
    if img is None:
        raise SystemExit(f"fwg-face: cannot read image {path}")
    return img


def _floats(v: Any, nd: int = 7) -> list:
    return np.round(np.asarray(v, dtype=np.float64), nd).tolist()


def embed_record(pipe: FacePipeline, img: np.ndarray) -> dict[str, Any]:
    a = pipe.analyze(img)
    d = a.detection
    return {
        "modelVersion": pipe.model_version,
        "issue": a.issue,
        "box": None if d is None else _floats(d.box, 3),
        "landmarks": None if d is None else _floats(d.landmarks, 3),
        "embedding": None if a.embedding is None else _floats(a.embedding),
    }


def cmd_embed(pipe: FacePipeline, args: argparse.Namespace) -> int:
    rec = embed_record(pipe, read_bgr(args.image))
    print(json.dumps(rec) if args.json else f"issue={rec['issue']} box={rec['box']}")
    return 0 if rec["issue"] is None else 2


def cmd_enroll(pipe: FacePipeline, args: argparse.Namespace) -> int:
    """Quality-gate each image, consistency-gate the good ones, print the mean template.

    `kept` and `disagreeing` use input image indexes; `issues[i]` is image i's quality issue."""
    issues, embs, where = [], [], []
    for i, path in enumerate(args.images):
        a = pipe.analyze(read_bgr(path))
        issues.append(a.issue)
        if a.embedding is not None:
            embs.append(a.embedding)
            where.append(i)
    ok, kept, disagreeing = consistency_gate(embs)
    kept_in = [where[k] for k in kept]
    out = {
        "ok": ok,
        "modelVersion": pipe.model_version,
        "kept": kept_in,
        "disagreeing": [[where[i], where[j], s] for i, j, s in disagreeing],
        "issues": issues,
        "template": _floats(mean_template([embs[k] for k in kept])) if ok else None,
    }
    print(json.dumps(out) if args.json else f"ok={ok} kept={kept_in} issues={issues}")
    return 0 if ok else 2


def cmd_parity(model_dir: Path, args: argparse.Namespace) -> int:
    """Write raw RGB8 copies (<rgb-dir>/<name>.rgb + .json) and Python reference results."""
    inputs: dict[str, Path] = {}
    for path in map(Path, args.images):
        name = f"{path.parent.name}-{path.stem}" if args.prefix_parent else path.stem
        if name in inputs:
            raise SystemExit(
                f"fwg-face: duplicate parity case name {name!r} for {inputs[name]} and {path}; "
                "use unique filenames or parent prefixes"
            )
        inputs[name] = path

    pipe = FacePipeline(model_dir)
    rgb_dir = Path(args.rgb_dir)
    rgb_dir.mkdir(parents=True, exist_ok=True)
    cases = []
    for name, path in inputs.items():
        bgr = read_bgr(str(path))
        rgb = np.ascontiguousarray(bgr[:, :, ::-1])
        h, w = rgb.shape[:2]
        data = rgb.tobytes()
        (rgb_dir / f"{name}.rgb").write_bytes(data)
        (rgb_dir / f"{name}.json").write_text(json.dumps({"width": w, "height": h}))
        rec = embed_record(pipe, bgr)
        if rec["issue"] is not None:
            print(f"skip {path}: {rec['issue']}", file=sys.stderr)
            continue
        rec.update(name=name, width=w, height=h, rgbSha256=hashlib.sha256(data).hexdigest())
        cases.append(rec)
    doc = {
        "$comment": "Python reference for CONTRACT 7.9, written by `fwg-face parity`. RGB inputs are "
                    "in eval/samples/rgb/ (gitignored; run scripts/fetch-samples.py).",
        "modelVersion": pipe.model_version,
        "cases": cases,
    }
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(doc, indent=1) + "\n")
    print(f"wrote {len(cases)} cases to {args.out}")
    return 0 if len(cases) >= 1 else 2


def cmd_bench(pipe: FacePipeline, args: argparse.Namespace) -> int:
    """Median per-stage time on IMAGE letterboxed into a 640x480 frame (kiosk camera size)."""
    import time

    img = read_bgr(args.image)
    f = min(640 / img.shape[1], 480 / img.shape[0])
    small = cv2.resize(img, (int(img.shape[1] * f), int(img.shape[0] * f)), interpolation=cv2.INTER_AREA)
    frame = np.zeros((480, 640, 3), np.uint8)
    y, x = (480 - small.shape[0]) // 2, (640 - small.shape[1]) // 2
    frame[y:y + small.shape[0], x:x + small.shape[1]] = small
    stages: dict[str, list[float]] = {"detect": [], "align": [], "embed": [], "analyze": []}
    for _ in range(args.runs + 1):  # first run warms up
        t0 = time.perf_counter()
        dets = pipe.detect(frame)
        t1 = time.perf_counter()
        crop = pipe.align(frame, dets[0])
        t2 = time.perf_counter()
        pipe.embed_aligned(crop)
        t3 = time.perf_counter()
        pipe.analyze(frame)
        t4 = time.perf_counter()
        for times, dt in zip(stages.values(), (t1 - t0, t2 - t1, t3 - t2, t4 - t3)):
            times.append(dt * 1000)
    print(" ".join(f"{k}={float(np.median(t[1:])):.2f}ms" for k, t in stages.items()))
    return 0


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(prog="fwg-face")
    ap.add_argument("--model-dir", default=None)
    sub = ap.add_subparsers(dest="cmd", required=True)
    e = sub.add_parser("embed")
    e.add_argument("image")
    e.add_argument("--json", action="store_true")
    n = sub.add_parser("enroll")
    n.add_argument("images", nargs="+")
    n.add_argument("--json", action="store_true")
    p = sub.add_parser("parity")
    p.add_argument("--out", required=True)
    p.add_argument("--rgb-dir", default=str(V2_ROOT / "eval" / "samples" / "rgb"))
    p.add_argument("--prefix-parent", action="store_true", help="name cases <parent dir>-<stem>")
    p.add_argument("images", nargs="+")
    b = sub.add_parser("bench")
    b.add_argument("image")
    b.add_argument("--runs", type=int, default=20)
    args = ap.parse_args(argv)
    model_dir = Path(args.model_dir) if args.model_dir else default_model_dir()
    if args.cmd == "parity":
        raise SystemExit(cmd_parity(model_dir, args))
    pipe = FacePipeline(model_dir)
    handler = {"embed": cmd_embed, "enroll": cmd_enroll, "bench": cmd_bench}[args.cmd]
    raise SystemExit(handler(pipe, args))


if __name__ == "__main__":
    main()
