import numpy as np
import pytest

from conftest import C
from fwg_face.detect import anchor_centers, decode, letterbox_size, nms, preprocess

DET = C["face"]["detector"]
SIZE = DET["inputSize"][0]


@pytest.mark.parametrize("h,w,expected", [
    (480, 640, (480, 640, 1.0)),
    (640, 480, (640, 480, 1.0)),
    (1000, 500, (640, 320, 0.64)),
    (720, 1280, (360, 640, 0.5)),
    (333, 1000, (213, 640, 213 / 333)),  # int() truncates
    (640, 640, (640, 640, 1.0)),
])
def test_letterbox_sizes(h, w, expected):
    new_h, new_w, scale = letterbox_size(h, w, SIZE)
    assert (new_h, new_w) == expected[:2]
    assert scale == pytest.approx(expected[2])


def test_preprocess_pastes_top_left_rgb_normalized():
    frame = np.zeros((480, 640, 3), np.uint8)
    frame[:, :] = (10, 20, 30)  # BGR
    blob, scale = preprocess(frame, DET)
    assert blob.shape == (1, 3, SIZE, SIZE) and blob.dtype == np.float32 and scale == 1.0
    assert blob[0, :, 0, 0] == pytest.approx([(30 - 127.5) / 128, (20 - 127.5) / 128, (10 - 127.5) / 128])
    assert blob[0, :, 479, 639] == pytest.approx(blob[0, :, 0, 0])
    assert (blob[0, :, 480:, :] == -127.5 / 128).all()  # zero padding below


def test_anchor_generation_count_and_order():
    counts = [len(anchor_centers(SIZE, s, DET["anchorsPerLocation"])) for s in DET["strides"]]
    assert counts == [12800, 3200, 800] and sum(counts) == 16800
    c = anchor_centers(SIZE, 8, 2)
    assert c[:5].tolist() == [[0, 0], [0, 0], [8, 0], [8, 0], [16, 0]]  # x inner, each twice
    assert c[160].tolist() == [0, 8]  # second row after 80 locations * 2


def synthetic_outputs(hits):
    """hits: list of (stride, anchor_index, score, dist[4], kps[10]) in stride units."""
    outs = []
    n = {s: (SIZE // s) ** 2 * 2 for s in DET["strides"]}
    for kind, width in (("score", 1), ("bbox", 4), ("kps", 10)):
        for s in DET["strides"]:
            outs.append(np.zeros((n[s], width), np.float32))
    for s, idx, score, dist, kps in hits:
        k = DET["strides"].index(s)
        outs[k][idx, 0] = score
        outs[k + 3][idx] = dist
        outs[k + 6][idx] = kps
    return outs


def test_decode_boxes_landmarks_scale_and_threshold():
    # stride 16, location (x=10, y=5) -> anchor index (5*40+10)*2 = 420, centre (160, 80)
    kps = [-1, -1, 1, -1, 0, 0, -1, 1, 1, 1]
    outs = synthetic_outputs([(16, 420, 0.9, [2, 3, 4, 5], kps), (8, 0, 0.49, [1, 1, 1, 1], [0] * 10)])
    dets = decode(outs, 0.5, DET)
    assert len(dets) == 1
    d = dets[0]
    assert d.box == pytest.approx(((160 - 32) / 0.5, (80 - 48) / 0.5, (160 + 64) / 0.5, (80 + 80) / 0.5))
    assert d.landmarks[0].tolist() == pytest.approx([(160 - 16) / 0.5, (80 - 16) / 0.5])
    assert d.landmarks[4].tolist() == pytest.approx([(160 + 16) / 0.5, (80 + 16) / 0.5])
    assert d.score == pytest.approx(0.9)


def test_nms_suppresses_overlap_above_threshold_and_sorts():
    boxes = np.array([[0, 0, 99, 99], [10, 0, 109, 99], [200, 200, 299, 299], [0, 0, 99, 99]], float)
    scores = np.array([0.8, 0.9, 0.7, 0.6])
    assert nms(boxes, scores, 0.4) == [1, 2]
    # IoU exactly 0.4 survives (suppress only > threshold): +1 areas, 100x100 boxes
    a = np.array([[0, 0, 99, 99], [0, 0, 99, 39]], float)
    assert nms(a, np.array([0.9, 0.8]), 0.4) == [0, 1]
    b = np.array([[0, 0, 99, 99], [0, 0, 99, 40]], float)
    assert nms(b, np.array([0.9, 0.8]), 0.4) == [0]


def test_decode_empty():
    assert decode(synthetic_outputs([]), 1.0, DET) == []
