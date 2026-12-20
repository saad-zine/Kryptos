"""Shared fixtures for the imaging pipeline tests.

Synthetic images are generated with numpy/OpenCV so the fast suite runs
offline. Dataset-driven tests are opt-in through ``ANONYMIZER_TEST_DATASET``.
"""

from __future__ import annotations

import os
from pathlib import Path

import cv2
import numpy as np
import pytest


@pytest.fixture
def blank_page() -> np.ndarray:
    """A white A4-like page."""
    return np.full((400, 600, 3), 255, dtype=np.uint8)


@pytest.fixture
def text_like_page() -> np.ndarray:
    """A page with black bars that look like text lines."""
    page = np.full((400, 600, 3), 255, dtype=np.uint8)
    for index in range(8):
        y = 40 + index * 40
        cv2.rectangle(page, (40, y), (540, y + 10), (0, 0, 0), -1)
    return page


@pytest.fixture
def rotated_text_page(text_like_page: np.ndarray) -> np.ndarray:
    """``text_like_page`` rotated counter-clockwise by 6 degrees."""
    height, width = text_like_page.shape[:2]
    matrix = cv2.getRotationMatrix2D((width / 2, height / 2), 6.0, 1.0)
    return cv2.warpAffine(
        text_like_page,
        matrix,
        (width, height),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_REPLICATE,
    )


@pytest.fixture(scope="session")
def external_dataset() -> Path:
    """Optional folder for the team's dataset, set via ``ANONYMIZER_TEST_DATASET``.

    The tests that use it are marked ``integration`` and skip when the variable
    is missing. Expected format: images and/or scanned PDFs in that folder.
    """
    raw = os.getenv("ANONYMIZER_TEST_DATASET", "").strip()
    if not raw:
        pytest.skip("ANONYMIZER_TEST_DATASET is not set")
    path = Path(raw)
    if not path.is_dir():
        pytest.skip(f"ANONYMIZER_TEST_DATASET does not exist: {path}")
    return path
