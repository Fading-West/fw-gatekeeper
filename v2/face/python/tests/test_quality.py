"""R-ENROLL-01..03. Shared cases (spec/fixtures/face/consistency.json) also run in face/web."""
import json

import numpy as np
import pytest

from conftest import FIXTURES
from fwg_face import consistency_gate, cosine, mean_template
from fwg_face.detect import Detection
from fwg_face.quality import primary_face, quality_issue

CASES = json.loads((FIXTURES / "consistency.json").read_text())


def vec(spec):
    v = np.zeros(512)
    for i, w in spec:
        v[i] = w
    return v / np.linalg.norm(v)


@pytest.mark.parametrize("case", CASES["consistency"], ids=lambda c: c["name"])
def test_shared_consistency_cases(case):
    ok, kept, dis = consistency_gate([vec(s) for s in case["embeddings"]], case.get("minPairwise"), case.get("minGood"))
    assert {"ok": ok, "kept": kept, "disagreeing": [list(p) for p in dis]} == case["expect"]


@pytest.mark.parametrize("case", CASES["quality"], ids=lambda c: c["name"])
def test_shared_quality_cases(case):
    assert quality_issue(case["boxes"]) == case["expect"]
    dets = [Detection(tuple(b), 0.9, np.zeros((5, 2), np.float32)) for b in case["boxes"]]
    p = primary_face(dets)
    assert (None if p is None else dets.index(p)) == case["primary"]


@pytest.mark.parametrize("bad", [np.full(512, np.nan), np.ones(128), np.full(512, np.inf)])
def test_invalid_embeddings_never_reach_selection(bad):
    with pytest.raises(ValueError):
        consistency_gate([bad, bad])


def test_cosine_rejects_mismatch_and_nonfinite_and_handles_zero():
    with pytest.raises(ValueError):
        cosine(np.ones(3), np.ones(4))
    with pytest.raises(ValueError):
        cosine(np.array([np.nan, 0.0]), np.ones(2))
    assert cosine(np.zeros(3), np.ones(3)) == 0.0


def test_mean_template_is_normalized_mean_and_outlier_free():
    a, c = vec([[0, 1]]), vec([[0, 1], [2, 0.15]])
    t = mean_template([a, c * 3])  # inputs are normalized before averaging
    assert t.dtype == np.float32 and np.linalg.norm(t) == pytest.approx(1, abs=1e-6)
    assert t[7] == 0
    expected = (a + c) / np.linalg.norm(a + c)
    assert t == pytest.approx(expected, abs=1e-6)
    with pytest.raises(ValueError):
        mean_template([])
