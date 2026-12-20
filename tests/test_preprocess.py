"""Preprocessing tests: geometry must stay invertible."""

from __future__ import annotations

import numpy as np
import pytest

from anonymizer.imaging.preprocess import estimate_noise, estimate_skew, preprocess


def test_preprocess_downscales_and_keeps_original_shape(text_like_page):
    result = preprocess(text_like_page, max_edge=300, deskew=False, denoise=False)
    assert result.original_shape == (600, 400)  # width, height
    assert max(result.image.shape[:2]) <= 300
    assert any(step.startswith("resize") for step in result.steps)


def test_preprocess_is_identity_when_no_geometry_changes(text_like_page):
    result = preprocess(
        text_like_page,
        max_edge=10_000,
        min_edge=0,
        deskew=False,
        denoise=False,
    )
    assert result.image.shape == text_like_page.shape
    assert result.transform.matrix == pytest.approx(np.eye(3), abs=1e-9)
    assert "resize" not in " ".join(result.steps)


def test_transform_round_trips_a_known_point(text_like_page):
    result = preprocess(text_like_page, max_edge=300, deskew=False, denoise=False)
    original_point = (123.0, 234.0)
    processed_point = result.transform.inverse().apply_point(*original_point)
    assert result.transform.apply_point(*processed_point) == pytest.approx(original_point, abs=1e-6)


def test_preprocess_does_not_mutate_the_input(text_like_page):
    before = text_like_page.copy()
    preprocess(text_like_page, max_edge=300, deskew=True)
    assert np.array_equal(text_like_page, before)


def test_estimate_skew_finds_the_correction_angle(rotated_text_page):
    angle = estimate_skew(rotated_text_page)
    assert abs(abs(angle) - 6.0) <= 2.0, f"unexpected angle: {angle}"


def test_deskew_step_keeps_the_mapping(rotated_text_page):
    result = preprocess(rotated_text_page, max_edge=10_000, min_edge=0, deskew=True)
    assert any(step.startswith("deskew") for step in result.steps)
    center = (300.0, 200.0)
    processed = result.transform.inverse().apply_point(*center)
    assert result.transform.apply_point(*processed) == pytest.approx(center, abs=1e-6)


def test_blank_page_is_not_deskewed(blank_page):
    assert estimate_skew(blank_page) == 0.0


def test_large_blob_like_a_face_does_not_tilt_straight_text(text_like_page):
    import cv2

    page = text_like_page.copy()
    page[:, :] = 255
    for index in range(3):
        y = 60 + index * 60
        cv2.rectangle(page, (120, y), (1100, y + 8), (0, 0, 0), -1)
    cv2.circle(page, (1500, 900), 260, (30, 60, 120), -1)
    assert estimate_skew(page) == 0.0


def test_invalid_image_raises():
    with pytest.raises(TypeError):
        preprocess("not an image")  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        preprocess(np.zeros((0, 0, 3), dtype=np.uint8))


def test_clean_page_skips_the_median_filter(text_like_page):
    result = preprocess(
        text_like_page,
        max_edge=10_000,
        min_edge=0,
        deskew=False,
    )
    joined = " | ".join(result.steps)
    assert "denoise skipped" in joined
    assert "median blur" not in joined


def test_noisy_scan_gets_median_denoising():
    rng = np.random.default_rng(7)
    noisy = np.clip(
        180 + rng.normal(0, 12, (160, 200, 3)), 0, 255
    ).astype(np.uint8)
    assert estimate_noise(noisy) >= 3.0

    result = preprocess(
        noisy,
        max_edge=10_000,
        min_edge=0,
        deskew=False,
    )
    assert any(step.startswith("median blur") for step in result.steps)
