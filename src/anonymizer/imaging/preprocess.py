"""OpenCV preprocessing that improves OCR without losing coordinates.

The module works on a copy: the caller's array is never mutated. Every
geometric step (resize, deskew) is recorded in a forward affine matrix; the
returned :class:`Transform` maps OCR boxes back to the original frame.

Steps that do not move pixels (denoise, contrast) leave the transform
unchanged. The deskew angle is estimated with a projection-profile search
bounded to +/-15 degrees, which is stable across OpenCV versions.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import cv2
import numpy as np

from anonymizer.imaging.coordinates import Transform, homogeneous
from anonymizer.imaging.imageops import to_bgr

# Guard rails: keep OCR input readable without exploding memory or runtime.
# 2560 matches EasyOCR's default detector canvas, so small text is not lost to
# an extra downscale before recognition.
DEFAULT_MAX_EDGE = 2560
DEFAULT_MIN_EDGE = 1000
DEFAULT_MAX_UPSCALE = 2.0
MAX_SKEW_DEGREES = 15.0
SKEW_STEP_DEGREES = 0.5
# Blind median filtering erases thin strokes and Arabic dots. It is applied
# only when the estimated noise level justifies it.
NOISE_DENOISE_THRESHOLD = 3.0
CLAHE_CLIP_LIMIT = 1.5


@dataclass
class Preprocessed:
    """A processed image plus the mapping back to the original frame."""

    image: np.ndarray
    transform: Transform
    steps: list[str] = field(default_factory=list)
    original_shape: tuple[int, int] = (0, 0)


def _scale_matrix(sx: float, sy: float) -> np.ndarray:
    return np.array([[sx, 0.0, 0.0], [0.0, sy, 0.0], [0.0, 0.0, 1.0]], dtype=np.float64)


def _rotate_expand(image: np.ndarray, angle: float) -> tuple[np.ndarray, np.ndarray]:
    """Rotate around the centre and grow the canvas so nothing is cropped."""
    height, width = image.shape[:2]
    matrix = cv2.getRotationMatrix2D((width / 2.0, height / 2.0), angle, 1.0)
    cos = abs(matrix[0, 0])
    sin = abs(matrix[0, 1])
    new_width = int(round(height * sin + width * cos))
    new_height = int(round(height * cos + width * sin))
    matrix[0, 2] += new_width / 2.0 - width / 2.0
    matrix[1, 2] += new_height / 2.0 - height / 2.0
    rotated = cv2.warpAffine(
        image,
        matrix,
        (new_width, new_height),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_REPLICATE,
    )
    return rotated, matrix


def estimate_skew(
    image: np.ndarray,
    *,
    max_angle: float = MAX_SKEW_DEGREES,
    step: float = SKEW_STEP_DEGREES,
) -> float:
    """Estimate the document skew in degrees (positive = counter-clockwise).

    A binary inverse mask is rotated over a bounded range and the angle that
    maximises the variance of the horizontal projection is kept. A blank or
    low-ink image returns ``0.0``.
    """
    if not isinstance(image, np.ndarray) or image.size == 0:
        return 0.0
    bgr = to_bgr(image)
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    height, width = gray.shape[:2]
    if height < 8 or width < 8:
        return 0.0

    # Work on a small copy: the score only needs the text orientation.
    scale = min(1.0, 600.0 / max(height, width))
    if scale < 1.0:
        gray = cv2.resize(gray, (max(8, int(width * scale)), max(8, int(height * scale))))
    _, binary = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)
    if cv2.countNonZero(binary) < 50:
        return 0.0

    height, width = binary.shape[:2]
    # Photos, portraits and illustrations produce large filled blobs whose
    # projection variance can outweigh the text and make the deskew rotate a
    # perfectly straight page (e.g. towards the +/-15 degree limit). Text
    # glyphs and tilted text lines have a low fill ratio because they are made
    # of thin strokes; drop large, mostly filled components.
    count, labels, stats, _ = cv2.connectedComponentsWithStats(binary, connectivity=8)
    max_blob_height = max(8.0, 0.15 * height)
    max_blob_width = max(8.0, 0.15 * width)
    if count > 1:
        keep = np.zeros_like(binary)
        for index in range(1, count):
            component_width = int(stats[index, cv2.CC_STAT_WIDTH])
            component_height = int(stats[index, cv2.CC_STAT_HEIGHT])
            area = int(stats[index, cv2.CC_STAT_AREA])
            box_area = max(1, component_width * component_height)
            is_large_blob = (
                component_width >= max_blob_width
                and component_height >= max_blob_height
                and area / box_area >= 0.45
            )
            if not is_large_blob:
                keep[labels == index] = 255
        binary = keep
        if cv2.countNonZero(binary) < 50:
            return 0.0

    center = (width / 2.0, height / 2.0)
    best_angle = 0.0
    best_score = -1.0
    for angle in np.arange(-max_angle, max_angle + 1e-9, step):
        matrix = cv2.getRotationMatrix2D(center, float(angle), 1.0)
        rotated = cv2.warpAffine(
            binary,
            matrix,
            (width, height),
            flags=cv2.INTER_NEAREST,
            borderValue=0,
        )
        projection = rotated.sum(axis=1, dtype=np.float64)
        score = float(projection.var())
        if score > best_score:
            best_score = score
            best_angle = float(angle)
    return best_angle


def estimate_noise(image: np.ndarray) -> float:
    """Estimate sensor/JPEG noise with Immerkaer's fast Laplacian method.

    A clean rendered page scores close to zero; a photographed or heavily
    compressed scan scores higher. The value only decides whether gentle
    denoising is safe, so it never needs to be exact.
    """
    if not isinstance(image, np.ndarray) or image.size == 0:
        return 0.0
    bgr = to_bgr(image)
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    if gray.shape[0] < 3 or gray.shape[1] < 3:
        return 0.0
    kernel = np.array([[1, -2, 1], [-2, 4, -2], [1, -2, 1]], dtype=np.float32)
    response = cv2.filter2D(gray.astype(np.float32), -1, kernel)
    return float(np.mean(np.abs(response)) * np.sqrt(np.pi / 2.0) / 6.0)


def preprocess(
    image: np.ndarray,
    *,
    max_edge: int = DEFAULT_MAX_EDGE,
    min_edge: int = DEFAULT_MIN_EDGE,
    max_upscale: float = DEFAULT_MAX_UPSCALE,
    deskew: bool = True,
    denoise: bool = True,
    grayscale: bool = False,
) -> Preprocessed:
    """Prepare an image for OCR and return it with an invertible transform."""
    original = to_bgr(image)
    original_shape = (original.shape[1], original.shape[0])  # width, height
    work = original.copy()
    forward = np.eye(3, dtype=np.float64)
    steps: list[str] = []

    height, width = work.shape[:2]
    longest = max(height, width)
    shortest = min(height, width)

    scale = 1.0
    if max_edge > 0 and longest > max_edge:
        scale = max_edge / longest
    elif min_edge > 0 and shortest < min_edge:
        scale = min(max_upscale, min_edge / shortest)
        if max_edge > 0:
            scale = min(scale, max_edge / longest)

    if abs(scale - 1.0) > 1e-6:
        new_width = max(1, int(round(width * scale)))
        new_height = max(1, int(round(height * scale)))
        interpolation = cv2.INTER_AREA if scale < 1.0 else cv2.INTER_CUBIC
        work = cv2.resize(work, (new_width, new_height), interpolation=interpolation)
        forward = _scale_matrix(new_width / width, new_height / height) @ forward
        steps.append(f"resize x{scale:.3f}")

    if deskew:
        angle = estimate_skew(work)
        if 0.3 <= abs(angle) <= MAX_SKEW_DEGREES:
            work, matrix = _rotate_expand(work, angle)
            forward = homogeneous(matrix) @ forward
            steps.append(f"deskew {angle:+.2f} deg")

    if denoise:
        noise = estimate_noise(work)
        if noise >= NOISE_DENOISE_THRESHOLD:
            work = cv2.medianBlur(work, 3)
            steps.append(f"median blur (noise {noise:.1f})")
        else:
            steps.append("denoise skipped (clean)")

    # CLAHE on the L channel keeps colour while improving faded scans.
    lab = cv2.cvtColor(work, cv2.COLOR_BGR2LAB)
    lightness, channel_a, channel_b = cv2.split(lab)
    lightness = cv2.createCLAHE(
        clipLimit=CLAHE_CLIP_LIMIT, tileGridSize=(8, 8)
    ).apply(lightness)
    work = cv2.cvtColor(cv2.merge([lightness, channel_a, channel_b]), cv2.COLOR_LAB2BGR)
    steps.append("clahe")

    if grayscale:
        gray = cv2.cvtColor(work, cv2.COLOR_BGR2GRAY)
        work = cv2.cvtColor(gray, cv2.COLOR_GRAY2BGR)
        steps.append("grayscale")

    return Preprocessed(
        image=work,
        transform=Transform.from_forward(forward),
        steps=steps,
        original_shape=original_shape,
    )
