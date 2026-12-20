"""Coordinate transform tests: processed -> original must be exact."""

from __future__ import annotations

import numpy as np
import pytest

from anonymizer.imaging.coordinates import Transform, homogeneous
from anonymizer.imaging.types import BBox


def test_identity_round_trip():
    transform = Transform.identity()
    assert transform.apply_point(12.0, 34.0) == pytest.approx((12.0, 34.0))
    assert transform.apply_bbox(BBox(1, 2, 3, 4)) == BBox(1, 2, 3, 4)


def test_scale_forward_maps_back_to_original():
    # Original -> processed: upscale by 2.
    transform = Transform.from_forward(np.array([[2.0, 0.0, 0.0], [0.0, 2.0, 0.0]]))
    assert transform.apply_point(20.0, 40.0) == pytest.approx((10.0, 20.0))
    assert transform.apply_bbox(BBox(20, 40, 60, 80)) == BBox(10, 20, 30, 40)


def test_rotation_forward_maps_back_to_original():
    # Original -> processed: rotate 90 degrees counter-clockwise around the origin.
    forward = np.array([[0.0, -1.0, 0.0], [1.0, 0.0, 0.0]])
    transform = Transform.from_forward(forward)
    # (1, 0) -> (0, 1) forward, so (0, 1) must map back to (1, 0).
    assert transform.apply_point(0.0, 1.0) == pytest.approx((1.0, 0.0), abs=1e-9)


def test_inverse_swaps_frames():
    transform = Transform.from_forward(np.array([[0.5, 0.0, 10.0], [0.0, 0.5, 20.0]]))
    original = (100.0, 200.0)
    processed = transform.inverse().apply_point(*original)
    assert transform.apply_point(*processed) == pytest.approx(original)


def test_bbox_is_never_smaller_than_the_mapped_corners():
    # Original -> processed: upscale by 2, so processed -> original halves.
    transform = Transform.from_forward(np.array([[2.0, 0.0, 0.0], [0.0, 2.0, 0.0]]))
    mapped = transform.apply_bbox(BBox(11, 21, 31, 41))
    # The exact extent is (5.5, 10.5)-(15.5, 20.5); the integer bbox must contain it.
    assert mapped.x1 <= 5.5
    assert mapped.y1 <= 10.5
    assert mapped.x2 >= 15.5
    assert mapped.y2 >= 20.5


def test_homogeneous_accepts_both_shapes():
    affine = np.array([[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]])
    assert homogeneous(affine).shape == (3, 3)
    identity = np.eye(3)
    assert np.array_equal(homogeneous(identity), identity)


def test_invalid_bbox_raises():
    with pytest.raises(ValueError):
        BBox(10, 10, 5, 20)


def test_iou_and_union():
    first = BBox(0, 0, 10, 10)
    second = BBox(5, 5, 15, 15)
    assert first.iou(second) == pytest.approx(25 / 175)
    assert first.union(second) == BBox(0, 0, 15, 15)
    assert first.iou(BBox(20, 20, 30, 30)) == 0.0
