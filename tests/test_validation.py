"""Quality validation tests: success is impossible when a guarantee is broken."""

from __future__ import annotations

import cv2
import numpy as np

from anonymizer.imaging.types import BBox, FaceBox, OcrBlock, OcrResult, ResolvedEntity
from anonymizer.imaging.validation import validate_blur, validate_boxes, validate_page


def sample_image() -> tuple[np.ndarray, BBox]:
    image = np.full((160, 200, 3), 210, dtype=np.uint8)
    bbox = BBox(40, 30, 120, 130)
    for y in range(bbox.y1, bbox.y2, 8):
        for x in range(bbox.x1, bbox.x2, 8):
            colour = (10, 10, 10) if (x // 8 + y // 8) % 2 else (250, 250, 250)
            cv2.rectangle(image, (x, y), (x + 7, y + 7), colour, -1)
    return image, bbox


def ocred(blocks: list[OcrBlock]) -> OcrResult:
    return OcrResult(text=" ".join(b.text for b in blocks), blocks=blocks)


def test_valid_blur_passes():
    image, bbox = sample_image()
    blurred = image.copy()
    blurred[bbox.y1 : bbox.y2, bbox.x1 : bbox.x2] = cv2.GaussianBlur(
        blurred[bbox.y1 : bbox.y2, bbox.x1 : bbox.x2], (21, 21), 0
    )
    result = validate_blur(image, blurred, [FaceBox(bbox=bbox, confidence=0.95)])
    assert result.ok


def test_failed_blur_is_reported():
    image, bbox = sample_image()
    result = validate_blur(image, image.copy(), [FaceBox(bbox=bbox, confidence=0.95)])
    assert not result.ok
    assert any("not blurred" in error for error in result.errors)


def test_modified_pixels_outside_faces_are_reported():
    image, bbox = sample_image()
    altered = image.copy()
    blurred_region = cv2.GaussianBlur(
        altered[bbox.y1 : bbox.y2, bbox.x1 : bbox.x2], (21, 21), 0
    )
    altered[bbox.y1 : bbox.y2, bbox.x1 : bbox.x2] = blurred_region
    altered[10, 10] = (0, 0, 0)  # text area would be touched here

    result = validate_blur(image, altered, [FaceBox(bbox=bbox, confidence=0.95)])

    assert not result.ok
    assert any("outside face boxes" in error for error in result.errors)


def test_changed_image_with_no_faces_is_reported():
    image, _ = sample_image()
    altered = image.copy()
    altered[0, 0] = (0, 0, 0)

    result = validate_blur(image, altered, [])

    assert not result.ok


def test_out_of_bounds_boxes_are_reported():
    ocr = ocred([OcrBlock("x", BBox(0, 0, 500, 40), 0.9, "fr")])
    faces = [FaceBox(BBox(-5, 0, 10, 10), 0.9)]
    entities = [
        ResolvedEntity(
            "x", "PERSON", 0, 1, 1.0, boxes=[BBox(0, 0, 999, 10)], resolved=True
        )
    ]

    result = validate_boxes(ocr, faces, entities, width=200, height=160)

    assert not result.ok
    assert len(result.errors) == 3


def test_unresolved_entity_is_only_a_warning():
    result = validate_boxes(
        ocred([]),
        [],
        [ResolvedEntity("x", "PERSON", 0, 1, 1.0, boxes=[], resolved=False)],
        width=200,
        height=160,
    )
    assert result.ok
    assert result.warnings


def test_resolved_entity_without_boxes_is_an_error():
    result = validate_boxes(
        ocred([]),
        [],
        [ResolvedEntity("x", "PERSON", 0, 1, 1.0, boxes=[], resolved=True)],
        width=200,
        height=160,
    )
    assert not result.ok


def test_validate_page_combines_geometry_and_blur_checks():
    image, bbox = sample_image()
    ocr = ocred([OcrBlock("abc", BBox(10, 10, 80, 30), 0.9, "fr")])
    entities = [
        ResolvedEntity(
            "abc", "PERSON", 0, 3, 1.0, boxes=[BBox(10, 10, 80, 30)], resolved=True
        )
    ]
    faces = [FaceBox(bbox=bbox, confidence=0.9)]

    failed = validate_page(
        original=image,
        final_image=image.copy(),
        ocr=ocr,
        faces=faces,
        entities=entities,
    )
    assert not failed.ok
