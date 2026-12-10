"""Real-model tests. Skip with a message when models or samples are absent (see conftest)."""
import json
import subprocess
import sys

import cv2
import numpy as np
import pytest

from conftest import C, FIXTURES, MODEL_DIR
from fwg_face import FreshFaceMatcher, NullLiveness, consistency_gate, cosine
from fwg_face.align import apply_transform, similarity_transform


def load(path):
    img = cv2.imread(str(path))
    assert img is not None, path
    return img


def test_blank_frame_has_no_face(pipe):
    a = pipe.analyze(np.zeros((480, 640, 3), np.uint8))
    assert (a.issue, a.detection, a.embedding) == ("no_face", None, None)


def test_sample_face_detects_aligns_and_embeds(pipe, samples):
    img = load(samples / "gallery" / "biden" / "0.png")
    dets = pipe.detect(img)
    assert len(dets) == 1 and dets[0].score >= C["face"]["detector"]["scoreThreshold"]
    crop = pipe.align(img, dets[0])
    assert crop.shape == (112, 112, 3) and crop.dtype == np.uint8
    # landmarks land near the ArcFace template (a real face is not exactly the template shape)
    m = similarity_transform(dets[0].landmarks, np.array(C["face"]["alignment"]["template"]))
    assert np.abs(apply_transform(m, dets[0].landmarks) - C["face"]["alignment"]["template"]).max() < 10
    e = pipe.embed_aligned(crop)
    assert e.shape == (512,) and e.dtype == np.float32 and np.linalg.norm(e) == pytest.approx(1, abs=1e-5)
    a = pipe.analyze(img)
    assert a.issue is None and cosine(a.embedding, e) == pytest.approx(1, abs=1e-6)


def test_quality_gate_on_real_frames(pipe, samples):
    a, b = load(samples / "gallery" / "biden" / "0.png"), load(samples / "gallery" / "harris" / "0.png")
    h = min(a.shape[0], b.shape[0])
    two = np.hstack([a[:h], b[:h]])
    assert pipe.analyze(two).issue == "multiple_faces"
    tiny = cv2.resize(a, (a.shape[1] // 6, a.shape[0] // 6), interpolation=cv2.INTER_AREA)
    canvas = np.zeros((480, 640, 3), np.uint8)
    canvas[: tiny.shape[0], : tiny.shape[1]] = tiny
    r = pipe.analyze(canvas)
    assert r.issue == "face_too_small" and r.detection is not None and r.embedding is None


def test_same_person_agrees_and_different_people_do_not(pipe, samples):
    emb = {p: [pipe.analyze(load(f)).embedding for f in sorted((samples / "gallery" / p).glob("*.png"))] for p in ("biden", "harris")}
    for p in emb:
        ok, kept, _ = consistency_gate(emb[p])
        assert ok, p
    assert cosine(emb["biden"][0], emb["harris"][0]) < C["recognition"]["matchThreshold"]


def test_door_matcher_approves_enrolled_face_after_consecutive_frames(pipe, samples):
    from fwg_face import mean_template

    roster = {p: mean_template([pipe.analyze(load(f)).embedding for f in sorted((samples / "gallery" / p).glob("*.png"))])
              for p in ("biden", "harris")}
    m = FreshFaceMatcher(C["recognition"]["matchThreshold"], C["recognition"]["minMargin"])
    m.set_roster(roster)
    probe = pipe.analyze(load(samples / "probes" / "biden" / "3.png")).embedding
    results = [m.match(probe, 1.0 + i * 0.2) for i in range(C["recognition"]["consecutiveFrames"])]
    assert [r.approved for r in results] == [False] * (len(results) - 1) + [True]
    assert results[-1].worker_id == "biden" and results[-1].decision == "accepted"


def test_python_reproduces_parity_references(pipe, samples):
    ref = json.loads((FIXTURES / "parity.json").read_text())
    assert ref["modelVersion"] == pipe.model_version and len(ref["cases"]) >= 5
    rgb_dir = samples / "rgb"
    if not rgb_dir.is_dir():
        pytest.skip("parity RGB inputs missing: run `fwg-face parity` (see eval/README.md)")
    for c in ref["cases"]:
        meta = json.loads((rgb_dir / f"{c['name']}.json").read_text())
        rgb = np.frombuffer((rgb_dir / f"{c['name']}.rgb").read_bytes(), np.uint8).reshape(meta["height"], meta["width"], 3)
        a = pipe.analyze(np.ascontiguousarray(rgb[:, :, ::-1]))
        assert np.abs(a.detection.landmarks - np.array(c["landmarks"])).max() < 0.01, c["name"]
        assert cosine(a.embedding, c["embedding"]) > 0.9999, c["name"]


def run_cli(*args):
    return subprocess.run([sys.executable, "-m", "fwg_face.cli", "--model-dir", str(MODEL_DIR), *args],
                          capture_output=True, text=True, timeout=120)


def test_cli_enroll_and_embed(pipe, samples):
    gallery = sorted(str(f) for f in (samples / "gallery" / "biden").glob("*.png"))
    r = run_cli("enroll", *gallery, "--json")
    assert r.returncode == 0, r.stderr
    out = json.loads(r.stdout)
    # 2009, 2013 and 2021 portraits: the 2021 one may be dropped by the consistency gate (R-ENROLL-02)
    assert out["ok"] and len(out["kept"]) >= C["enrollment"]["minGoodFrames"] and out["issues"] == [None] * 3
    assert out["modelVersion"] == C["face"]["modelVersion"] and len(out["template"]) == 512
    probe = json.loads(run_cli("embed", str(samples / "probes" / "biden" / "3.png"), "--json").stdout)
    assert set(probe) == {"modelVersion", "issue", "box", "landmarks", "embedding"}
    assert cosine(probe["embedding"], out["template"]) >= C["recognition"]["matchThreshold"]
    mixed = run_cli("enroll", gallery[0], str(samples / "gallery" / "harris" / "0.png"), "--json")
    assert mixed.returncode == 2 and json.loads(mixed.stdout)["ok"] is False


def test_null_liveness_is_unavailable_and_never_passes():
    lv = NullLiveness()
    assert lv.available is False and C["face"]["liveness"] is None
    with pytest.raises(RuntimeError):
        lv.check(np.zeros((1, 1, 3), np.uint8), None)
