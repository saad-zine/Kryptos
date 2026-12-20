"""Face blur tests (masking works, outside pixels untouched) and YuNet path setup."""

from __future__ import annotations

import cv2
import numpy as np
import pytest

from anonymizer.imaging.faces import (
    YUNET_ENV,
    FaceModelUnavailable,
    YuNetFaceDetector,
    blur_faces,
    resolve_model_path,
)
from anonymizer.imaging.types import BBox, FaceBox


def patterned_face_image() -> tuple[np.ndarray, BBox]:
    """A 200x160 image with a high-contrast square standing for a face."""
    image = np.full((160, 200, 3), 200, dtype=np.uint8)
    face_bbox = BBox(40, 30, 120, 130)
    for y in range(face_bbox.y1, face_bbox.y2, 8):
        for x in range(face_bbox.x1, face_bbox.x2, 8):
            colour = (20, 20, 20) if ((x // 8 + y // 8) % 2 == 0) else (240, 240, 240)
            cv2.rectangle(image, (x, y), (x + 7, y + 7), colour, -1)
    return image, face_bbox


def test_blur_changes_face_pixels_and_nothing_else():
    image, face_bbox = patterned_face_image()
    blurred = blur_faces(image, [FaceBox(bbox=face_bbox, confidence=0.99)])

    assert blurred.shape == image.shape
    assert not np.array_equal(blurred, image)

    mask = np.ones(image.shape[:2], dtype=bool)
    mask[face_bbox.y1 : face_bbox.y2, face_bbox.x1 : face_bbox.x2] = False
    assert np.array_equal(blurred[mask], image[mask])

    inside = blurred[face_bbox.y1 : face_bbox.y2, face_bbox.x1 : face_bbox.x2].astype(int)
    original_inside = image[face_bbox.y1 : face_bbox.y2, face_bbox.x1 : face_bbox.x2]
    assert np.abs(inside - original_inside.astype(int)).mean() > 2.0


@pytest.mark.parametrize("style", ["gaussian", "pixelate", "solid"])
def test_every_blur_style_works(style):
    image, face_bbox = patterned_face_image()
    blurred = blur_faces(
        image,
        [FaceBox(bbox=face_bbox, confidence=0.9)],
        style=style,
        strength=21,
    )
    assert not np.array_equal(blurred, image)
    if style == "solid":
        region = blurred[face_bbox.y1 : face_bbox.y2, face_bbox.x1 : face_bbox.x2]
        colours = np.unique(region.reshape(-1, 3), axis=0)
        assert len(colours) == 1


def test_blur_does_not_mutate_the_input():
    image, face_bbox = patterned_face_image()
    before = image.copy()
    blur_faces(image, [FaceBox(bbox=face_bbox, confidence=0.9)])
    assert np.array_equal(image, before)


def test_blur_without_faces_returns_an_equal_copy():
    image, _ = patterned_face_image()
    result = blur_faces(image, [])
    assert np.array_equal(result, image)
    assert result is not image


def test_blur_clamps_boxes_outside_the_image():
    image, _ = patterned_face_image()
    face = FaceBox(bbox=BBox(-20, -20, 60, 60), confidence=0.9)
    blurred = blur_faces(image, [face])
    assert not np.array_equal(blurred, image)


def test_resolve_model_path_prefers_explicit_path(tmp_path, monkeypatch):
    model = tmp_path / "yunet.onnx"
    model.write_bytes(b"placeholder")
    monkeypatch.setenv(YUNET_ENV, str(tmp_path / "missing.onnx"))
    assert resolve_model_path(model) == model


def test_resolve_model_path_uses_environment_variable(tmp_path, monkeypatch):
    model = tmp_path / "custom.onnx"
    model.write_bytes(b"placeholder")
    monkeypatch.setenv(YUNET_ENV, str(model))
    assert resolve_model_path() == model


def test_missing_model_raises_unavailable(tmp_path, monkeypatch):
    monkeypatch.setenv(YUNET_ENV, str(tmp_path / "absent.onnx"))
    with pytest.raises(FaceModelUnavailable):
        resolve_model_path()


@pytest.mark.integration
def test_yunet_detector_runs_when_model_is_present():
    try:
        model = resolve_model_path()
    except FaceModelUnavailable:
        pytest.skip("YuNet model not downloaded; run scripts/download_yunet.py")

    image = np.full((240, 320, 3), 128, dtype=np.uint8)
    detector = YuNetFaceDetector(model)
    faces = detector.detect(image)
    assert isinstance(faces, list)
