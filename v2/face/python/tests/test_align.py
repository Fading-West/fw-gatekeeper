import math

import numpy as np
import pytest

from conftest import C
from fwg_face.align import apply_transform, similarity_transform, warp

TEMPLATE = np.array(C["face"]["alignment"]["template"])


def test_template_maps_to_itself():
    m = similarity_transform(TEMPLATE, TEMPLATE)
    assert m == pytest.approx(np.array([[1, 0, 0], [0, 1, 0]]), abs=1e-12)


@pytest.mark.parametrize("angle,scale,shift", [(25, 2.7, (300, 140)), (-40, 0.6, (-5, 12)), (180, 1.3, (50, 60))])
def test_rotated_scaled_face_maps_back_to_template(angle, scale, shift):
    t = math.radians(angle)
    rot = scale * np.array([[math.cos(t), -math.sin(t)], [math.sin(t), math.cos(t)]])
    face = TEMPLATE @ rot.T + shift
    m = similarity_transform(face, TEMPLATE)
    assert np.abs(apply_transform(m, face) - TEMPLATE).max() < 0.5


def test_noisy_landmarks_fit_by_least_squares_without_reflection():
    rng = np.random.default_rng(1)
    face = TEMPLATE * 2 + 100 + rng.normal(0, 1.0, TEMPLATE.shape)
    m = similarity_transform(face, TEMPLATE)
    assert np.abs(apply_transform(m, face) - TEMPLATE).max() < 1.5
    assert np.linalg.det(m[:, :2]) > 0  # rotation + uniform scale, never a mirror
    mirrored = face * [-1, 1]
    assert np.linalg.det(similarity_transform(mirrored, TEMPLATE)[:, :2]) > 0


def test_degenerate_landmarks_raise():
    with pytest.raises(ValueError):
        similarity_transform(np.zeros((5, 2)), TEMPLATE)


def test_warp_samples_source_with_zero_border():
    img = np.full((50, 50, 3), 200, np.uint8)
    m = np.array([[1.0, 0, 0], [0, 1.0, 0]])
    out = warp(img, m, (112, 112), C["face"]["alignment"]["borderValue"])
    assert out.shape == (112, 112, 3)
    assert (out[:49, :49] == 200).all() and (out[60:, 60:] == 0).all()
