"""Invertible coordinate transforms between the processed and original frames.

Preprocessing (resize, deskew, crop) is described by a forward affine matrix
``A`` mapping original coordinates to processed coordinates. :class:`Transform`
stores ``A`` inverted, so callers can map OCR boxes back with one call and
never guess.

Only affine transforms are supported here. A perspective correction would need
a full homography; the class already stores a 3x3 matrix, so switching later
does not change the public API.
"""

from __future__ import annotations

import numpy as np

from anonymizer.imaging.types import BBox


def homogeneous(affine: np.ndarray) -> np.ndarray:
    """Lift a 2x3 affine matrix to a 3x3 homogeneous matrix."""
    matrix = np.asarray(affine, dtype=np.float64)
    if matrix.shape == (3, 3):
        return matrix
    if matrix.shape != (2, 3):
        raise ValueError(f"expected a 2x3 or 3x3 matrix, got {matrix.shape}")
    result = np.eye(3, dtype=np.float64)
    result[:2, :] = matrix
    return result


class Transform:
    """Maps points from the processed frame back to the original frame."""

    __slots__ = ("_matrix", "_inverse")

    def __init__(self, matrix: np.ndarray) -> None:
        value = np.asarray(matrix, dtype=np.float64)
        if value.shape != (3, 3):
            raise ValueError(f"expected a 3x3 matrix, got {value.shape}")
        if not np.isfinite(value).all():
            raise ValueError("transform matrix contains non-finite values")
        self._matrix = value
        self._inverse = np.linalg.inv(value)

    @classmethod
    def identity(cls) -> Transform:
        return cls(np.eye(3, dtype=np.float64))

    @classmethod
    def from_forward(cls, forward: np.ndarray) -> Transform:
        """Build a processed -> original transform from an original -> processed one."""
        return cls(np.linalg.inv(homogeneous(forward)))

    @property
    def matrix(self) -> np.ndarray:
        """The processed -> original matrix (a copy)."""
        return self._matrix.copy()

    def apply_point(self, x: float, y: float) -> tuple[float, float]:
        """Map one processed point to the original frame."""
        point = self._matrix @ np.array([x, y, 1.0], dtype=np.float64)
        w = point[2] if point[2] != 0 else 1.0
        return float(point[0] / w), float(point[1] / w)

    def apply_bbox(self, bbox: BBox) -> BBox:
        """Map a processed bbox to the smallest bbox containing it in the original frame."""
        corners = [
            self.apply_point(x, y)
            for x in (bbox.x1, bbox.x2)
            for y in (bbox.y1, bbox.y2)
        ]
        xs = [corner[0] for corner in corners]
        ys = [corner[1] for corner in corners]
        return BBox.from_floats(min(xs), min(ys), max(xs), max(ys))

    def inverse(self) -> Transform:
        """Return the original -> processed transform."""
        return Transform(self._inverse)
