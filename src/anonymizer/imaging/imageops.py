"""Small array helpers shared by the vision modules."""

from __future__ import annotations

import cv2
import numpy as np


def to_bgr(image: np.ndarray) -> np.ndarray:
    """Validate an image and return a contiguous 3-channel uint8 BGR array."""
    if not isinstance(image, np.ndarray):
        raise TypeError("image must be a numpy array")
    if image.size == 0:
        raise ValueError("image is empty")
    if image.dtype != np.uint8:
        image = cv2.convertScaleAbs(image)
    if image.ndim == 2:
        return cv2.cvtColor(image, cv2.COLOR_GRAY2BGR)
    if image.ndim != 3:
        raise ValueError(f"unsupported image shape: {image.shape}")
    channels = image.shape[2]
    if channels == 3:
        return np.ascontiguousarray(image)
    if channels == 4:
        return cv2.cvtColor(image, cv2.COLOR_BGRA2BGR)
    raise ValueError(f"unsupported channel count: {channels}")
