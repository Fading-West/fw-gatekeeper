"""Recognition accuracy harness. Owner: builder B. See eval/README.md.

cd v2/eval && uv run --project ../face/python python -m fwg_eval --gallery DIR --probes DIR

gallery/<person>/*.png are enrolled exactly as production does (quality gate, consistency gate,
mean template). probes/<person>/*.png are matched one frame at a time against every template with
the door rules (threshold + margin). A probe whose person has no template is an impostor.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import cv2
import numpy as np

from fwg_face import FacePipeline, consistency_gate, load_constants, mean_template
from fwg_face.cli import default_model_dir
from fwg_face.matcher import has_margin

IMAGE_EXT = {".png", ".jpg", ".jpeg", ".bmp", ".webp"}


def images(root: Path) -> dict[str, list[Path]]:
    people = {}
    for d in sorted(p for p in root.iterdir() if p.is_dir()):
        files = sorted(f for f in d.iterdir() if f.suffix.lower() in IMAGE_EXT)
        if files:
            people[d.name] = files
    return people


def embed_all(pipe: FacePipeline, files: list[Path], issues: dict[str, int]) -> list[np.ndarray]:
    out = []
    for f in files:
        img = cv2.imread(str(f), cv2.IMREAD_COLOR)
        a = pipe.analyze(img) if img is not None else None
        if a is None or a.embedding is None:
            key = "unreadable" if a is None else str(a.issue)
            issues[key] = issues.get(key, 0) + 1
            print(f"  skip {f}: {key}", file=sys.stderr)
            continue
        out.append(a.embedding)
    return out


def stats(xs: list[float]) -> dict[str, float | int | None]:
    if not xs:
        return {"n": 0, "min": None, "median": None, "mean": None, "max": None}
    a = np.asarray(xs)
    return {"n": len(xs), "min": round(float(a.min()), 4), "median": round(float(np.median(a)), 4),
            "mean": round(float(a.mean()), 4), "max": round(float(a.max()), 4)}


def evaluate(pipe: FacePipeline, gallery: Path, probes: Path, thresholds: list[float], min_margin: float) -> dict:
    issues: dict[str, int] = {}
    max_embs = load_constants()["enrollment"]["maxEmbeddings"]
    templates, enroll_failed = {}, []
    for person, files in images(gallery).items():
        embs = embed_all(pipe, files[:max_embs], issues)
        ok, kept, _ = consistency_gate(embs) if embs else (False, [], [])
        if ok:
            templates[person] = mean_template([embs[k] for k in kept])
        else:
            enroll_failed.append(person)
    ids = list(templates)
    matrix = np.stack([templates[p] for p in ids]) if ids else np.zeros((0, 512))
    rows = []  # (truth_in_gallery, truth, ranked [(score, person)])
    for person, files in images(probes).items():
        for e in embed_all(pipe, files, issues):
            s = matrix @ e
            ranked = sorted(zip(s.tolist(), ids), reverse=True)
            rows.append((person in templates, person, ranked))
    genuine = [r for r in rows if r[0]]
    table = []
    for t in thresholds:
        fr = fa = 0
        pair_fa = pair_n = 0
        for known, truth, ranked in rows:
            accepted = None
            if ranked and ranked[0][0] >= t and has_margin(ranked[0][0], ranked[1][0] if len(ranked) > 1 else None, min_margin):
                accepted = ranked[0][1]
            if known and accepted != truth:
                fr += 1
            if accepted is not None and accepted != truth:
                fa += 1
            for score, who in ranked:
                if who != truth:
                    pair_n += 1
                    pair_fa += score >= t
        table.append({"threshold": t, "FRR": fr / len(genuine) if genuine else None,
                      "FAR": fa / len(rows) if rows else None, "pairFAR": pair_fa / pair_n if pair_n else None})
    genuine_scores = [dict((p, s) for s, p in r[2])[r[1]] for r in genuine]
    impostor_best = [next((s for s, p in r[2] if p != r[1]), None) for r in rows]
    margins = [r[2][0][0] - r[2][1][0] for r in genuine if len(r[2]) > 1 and r[2][0][1] == r[1]]
    return {
        "modelVersion": pipe.model_version, "minMargin": min_margin,
        "gallery": {"enrolled": ids, "enrollFailed": enroll_failed},
        "probes": {"total": len(rows), "genuine": len(genuine), "impostorOnly": len(rows) - len(genuine),
                   "rank1Correct": sum(1 for r in genuine if r[2] and r[2][0][1] == r[1])},
        "qualityIssues": issues, "table": table,
        "genuineScore": stats(genuine_scores), "bestImpostorScore": stats([s for s in impostor_best if s is not None]),
        "genuineMargin": stats(margins),
    }


def print_report(r: dict) -> None:
    print(f"model {r['modelVersion']}  minMargin {r['minMargin']}")
    print(f"enrolled {len(r['gallery']['enrolled'])} people {r['gallery']['enrolled']}; failed {r['gallery']['enrollFailed']}")
    p = r["probes"]
    print(f"probes {p['total']} (genuine {p['genuine']}, impostor-only {p['impostorOnly']}), rank-1 correct {p['rank1Correct']}/{p['genuine']}")
    if r["qualityIssues"]:
        print(f"skipped for quality: {r['qualityIssues']}")
    fmt = lambda x: "   -  " if x is None else f"{x:6.3f}"
    print("threshold    FRR    FAR  pairFAR")
    for row in r["table"]:
        print(f"   {row['threshold']:.2f}   {fmt(row['FRR'])} {fmt(row['FAR'])}  {fmt(row['pairFAR'])}")
    for k in ("genuineScore", "bestImpostorScore", "genuineMargin"):
        print(f"{k:18} {r[k]}")


def main(argv: list[str] | None = None) -> int:
    C = load_constants()
    ap = argparse.ArgumentParser(prog="fwg_eval", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--gallery", type=Path, required=True)
    ap.add_argument("--probes", type=Path, required=True)
    ap.add_argument("--model-dir", type=Path, default=None)
    ap.add_argument("--min-margin", type=float, default=C["recognition"]["minMargin"])
    ap.add_argument("--from", dest="lo", type=float, default=0.30)
    ap.add_argument("--to", dest="hi", type=float, default=0.70)
    ap.add_argument("--step", type=float, default=0.05)
    ap.add_argument("--json", type=Path, help="also write the report as JSON")
    a = ap.parse_args(argv)
    n = int(round((a.hi - a.lo) / a.step))
    thresholds = [round(a.lo + i * a.step, 4) for i in range(n + 1)]
    pipe = FacePipeline(a.model_dir or default_model_dir())
    report = evaluate(pipe, a.gallery, a.probes, thresholds, a.min_margin)
    print_report(report)
    if a.json:
        a.json.parent.mkdir(parents=True, exist_ok=True)
        a.json.write_text(json.dumps(report, indent=1) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
