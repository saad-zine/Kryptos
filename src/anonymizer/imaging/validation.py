"""Quality validation: a page is never reported successful unless checked.

The validator compares the final image with the original one and verifies the
geometry of every box. Two guarantees matter most:

* pixels OUTSIDE face boxes are unchanged, which proves that no text was
  masked, blurred or moved;
* pixels INSIDE every face box did change, which proves that the blur was
  actually applied.

When a guarantee cannot be verified, :class:`ValidationResult` carries an
explicit error and the pipeline refuses to report ``success``.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import cv2
import numpy as np

from anonymizer.imaging.types import BBox, FaceBox, OcrResult, ResolvedEntity

MIN_BLUR_DELTA = 2.0
MIN_FACE_AREA = 16


@dataclass
class ValidationResult:
    """Outcome of the checks run on one page."""

    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.errors


def _check_bbox(name: str, bbox: BBox, width: int, height: int, errors: list[str]) -> None:
    if bbox.x1 < 0 or bbox.y1 < 0 or bbox.x2 > width or bbox.y2 > height:
        errors.append(f"{name} is outside the image bounds")
    elif bbox.width <= 0 or bbox.height <= 0:
        errors.append(f"{name} is degenerate")


def validate_boxes(
    ocr: OcrResult,
    faces: list[FaceBox],
    entities: list[ResolvedEntity],
    *,
    width: int,
    height: int,
) -> ValidationResult:
    """Check that every box is inside the image and not degenerate."""
    result = ValidationResult()
    for index, block in enumerate(ocr.blocks):
        _check_bbox(f"ocr block {index}", block.bbox, width, height, result.errors)
        if not 0.0 <= block.confidence <= 1.0:
            result.errors.append(f"ocr block {index} has an invalid confidence")
    for index, face in enumerate(faces):
        _check_bbox(f"face {index}", face.bbox, width, height, result.errors)
        if not 0.0 <= face.confidence <= 1.0:
            result.warnings.append(f"face {index} has a confidence outside [0, 1]")
    for index, entity in enumerate(entities):
        if not entity.resolved:
            result.warnings.append(
                f"entity {index} ({entity.label}) could not be located"
            )
            continue
        if not entity.boxes:
            result.errors.append(f"entity {index} is marked resolved without boxes")
        for box in entity.boxes:
            _check_bbox(f"entity {index}", box, width, height, result.errors)
    return result


def _mean_abs_difference(first: np.ndarray, second: np.ndarray, bbox: BBox) -> float:
    left = first[bbox.y1 : bbox.y2, bbox.x1 : bbox.x2].astype(np.int16)
    right = second[bbox.y1 : bbox.y2, bbox.x1 : bbox.x2].astype(np.int16)
    return float(np.abs(left - right).mean())


def validate_blur(
    original: np.ndarray,
    final_image: np.ndarray,
    faces: list[FaceBox],
) -> ValidationResult:
    """Verify that faces changed and that nothing else did."""
    result = ValidationResult()
    if final_image.shape != original.shape:
        result.errors.append("final image dimensions differ from the original")
        return result
    if final_image.dtype != original.dtype:
        result.errors.append("final image dtype differs from the original")
        return result

    height, width = original.shape[:2]
    if not faces:
        if not np.array_equal(original, final_image):
            result.errors.append("image changed although no face was detected")
        return result

    mask = np.zeros((height, width), dtype=np.uint8)
    for face in faces:
        bbox = face.bbox.clamp(width, height)
        if bbox.width > 0 and bbox.height > 0:
            mask[bbox.y1 : bbox.y2, bbox.x1 : bbox.x2] = 255

    difference = cv2.absdiff(original, final_image)
    if difference.ndim == 3:
        difference = difference.max(axis=2)
    outside = difference[mask == 0]
    if outside.size and int(outside.max()) > 0:
        result.errors.append("pixels outside face boxes were modified")

    for index, face in enumerate(faces):
        bbox = face.bbox.clamp(width, height)
        if bbox.area < MIN_FACE_AREA:
            continue
        delta = _mean_abs_difference(original, final_image, bbox)
        if delta < MIN_BLUR_DELTA:
            result.errors.append(f"face {index} was not blurred")

    return result


def validate_page(
    *,
    original: np.ndarray,
    final_image: np.ndarray,
    ocr: OcrResult,
    faces: list[FaceBox],
    entities: list[ResolvedEntity],
) -> ValidationResult:
    """Run every geometry and blur check for one page."""
    height, width = original.shape[:2]
    boxes = validate_boxes(ocr, faces, entities, width=width, height=height)
    blur = validate_blur(original, final_image, faces)

    combined = ValidationResult(errors=list(boxes.errors), warnings=list(boxes.warnings))
    combined.errors.extend(blur.errors)
    combined.warnings.extend(blur.warnings)
    return combined
