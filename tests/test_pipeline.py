"""Pipeline tests: branch isolation, status honesty, PDF output, no text masking."""

from __future__ import annotations

import re

import cv2
import numpy as np
import pytest

from anonymizer.imaging import pipeline as pipeline_module
from anonymizer.imaging.ner_adapter import ExistingEngineNerAdapter, NerEntity, NullNerAdapter
from anonymizer.imaging.ocr_engine import OcrError
from anonymizer.imaging.pipeline import analyze_document, analyze_page
from anonymizer.imaging.types import BBox, FaceBox, OcrBlock, OcrResult


def sample_page() -> tuple[np.ndarray, BBox]:
    image = np.full((220, 320, 3), 215, dtype=np.uint8)
    face = BBox(60, 40, 160, 170)
    for y in range(face.y1, face.y2, 8):
        for x in range(face.x1, face.x2, 8):
            colour = (15, 15, 15) if (x // 8 + y // 8) % 2 else (245, 245, 245)
            cv2.rectangle(image, (x, y), (x + 7, y + 7), colour, -1)
    return image, face


class FakeOcr:
    def __init__(self, blocks: list[OcrBlock] | None = None, failure: Exception | None = None):
        self.blocks = blocks or []
        self.failure = failure
        self.calls = 0

    def read(self, image: np.ndarray, transform: object | None = None) -> OcrResult:
        self.calls += 1
        if self.failure is not None:
            raise self.failure
        return OcrResult(
            text=" ".join(block.text for block in self.blocks),
            blocks=list(self.blocks),
            languages=sorted({block.language for block in self.blocks}),
        )


class FakeFaces:
    def __init__(self, faces: list[FaceBox] | None = None, failure: Exception | None = None):
        self.faces = faces or []
        self.failure = failure
        self.calls = 0

    def detect(self, image: np.ndarray) -> list[FaceBox]:
        self.calls += 1
        if self.failure is not None:
            raise self.failure
        return list(self.faces)


class BrokenNer:
    def detect(self, request):
        raise RuntimeError("ner down")


def email_block(image_width: int = 320) -> OcrBlock:
    return OcrBlock(
        text="Email: jean@example.com",
        bbox=BBox(10, 180, min(300, image_width - 10), 210),
        confidence=0.95,
        language="fr",
    )


def test_analyze_page_success_blurs_faces_and_keeps_text():
    image, face_bbox = sample_page()
    faces = FakeFaces([FaceBox(bbox=face_bbox, confidence=0.99)])
    ocr = FakeOcr([email_block()])

    page = analyze_page(image, ocr=ocr, faces=faces, ner=ExistingEngineNerAdapter())

    assert page.status == "success"
    assert page.final_image is not None
    assert page.final_image.shape == image.shape
    assert ocr.calls == 1
    assert faces.calls == 1

    mask = np.ones(image.shape[:2], dtype=bool)
    mask[face_bbox.y1 : face_bbox.y2, face_bbox.x1 : face_bbox.x2] = False
    assert np.array_equal(page.final_image[mask], image[mask])

    assert len(page.entities) == 1
    entity = page.entities[0]
    assert entity.resolved
    assert entity.boxes == [ocr.blocks[0].bbox]
    assert page.text_anonymized is False
    assert page.ocr.blocks == [ocr.blocks[0]] or page.ocr.blocks == ocr.blocks


def test_ocr_failure_does_not_lose_face_anonymisation():
    image, face_bbox = sample_page()
    faces = FakeFaces([FaceBox(bbox=face_bbox, confidence=0.99)])
    ocr = FakeOcr(failure=OcrError("ocr failed"))

    page = analyze_page(image, ocr=ocr, faces=faces, ner=NullNerAdapter())

    assert page.ocr.status == "error"
    assert page.faces.status == "success"
    assert page.final_image is not None
    assert not np.array_equal(page.final_image, image)
    assert page.status == "partial"
    assert any("OCR failed" in warning for warning in page.warnings)
    assert page.entities == []


def test_face_failure_does_not_lose_ocr_metadata():
    image, _ = sample_page()
    faces = FakeFaces(failure=RuntimeError("detector exploded"))
    ocr = FakeOcr([email_block()])

    page = analyze_page(image, ocr=ocr, faces=faces, ner=ExistingEngineNerAdapter())

    assert page.ocr.status == "success"
    assert page.faces.status == "error"
    assert page.final_image is not None
    assert np.array_equal(page.final_image, image)
    assert page.status == "partial"
    assert any("face detection failed" in warning for warning in page.warnings)
    assert len(page.entities) == 1


def test_missing_face_model_is_explicitly_unavailable():
    from anonymizer.imaging.faces import FaceModelUnavailable

    image, _ = sample_page()
    faces = FakeFaces(failure=FaceModelUnavailable("no model"))
    ocr = FakeOcr([email_block()])

    page = analyze_page(image, ocr=ocr, faces=faces)

    assert page.faces.status == "unavailable"
    assert page.status == "partial"
    assert np.array_equal(page.final_image, image)


def test_no_face_detector_configured_never_reports_success():
    image, _ = sample_page()
    page = analyze_page(image, ocr=FakeOcr([email_block()]), faces=None)

    assert page.faces.status == "unavailable"
    assert page.status == "partial"


def test_ner_failure_is_reported_and_not_success():
    image, face_bbox = sample_page()
    page = analyze_page(
        image,
        ocr=FakeOcr([email_block()]),
        faces=FakeFaces([FaceBox(bbox=face_bbox, confidence=0.99)]),
        ner=BrokenNer(),
    )

    assert page.status == "partial"
    assert any("NER step failed" in warning for warning in page.warnings)
    assert page.entities == []


def test_unresolved_entity_downgrades_the_status():
    image, face_bbox = sample_page()

    class GhostNer:
        def detect(self, request):
            return [NerEntity(text="introuvable", label="PERSON", start=0, end=6)]

    page = analyze_page(
        image,
        ocr=FakeOcr([email_block()]),
        faces=FakeFaces([FaceBox(bbox=face_bbox, confidence=0.99)]),
        ner=GhostNer(),
    )

    assert page.entities and not page.entities[0].resolved
    assert page.status == "partial"


def test_failed_blur_cannot_be_reported_as_success(monkeypatch):
    image, face_bbox = sample_page()
    monkeypatch.setattr(pipeline_module, "blur_faces", lambda image, faces, **kwargs: image.copy())

    page = analyze_page(
        image,
        ocr=FakeOcr([email_block()]),
        faces=FakeFaces([FaceBox(bbox=face_bbox, confidence=0.99)]),
    )

    assert page.status == "failed"
    assert any("quality validation failed" in warning for warning in page.warnings)


def test_invalid_image_raises_value_error():
    with pytest.raises((ValueError, TypeError)):
        analyze_page("not an image", ocr=FakeOcr(), faces=None)  # type: ignore[arg-type]


def test_real_engine_ocr_with_empty_blocks_is_not_needed():
    # Existing regex engine only sees the text that OCR produced.
    image, face_bbox = sample_page()
    ocr = FakeOcr([OcrBlock("jean@example.com", BBox(10, 10, 200, 40), 0.9, "fr")])
    page = analyze_page(
        image,
        ocr=ocr,
        faces=FakeFaces([FaceBox(bbox=face_bbox, confidence=0.9)]),
        ner=ExistingEngineNerAdapter(),
    )
    assert page.entities[0].label == "EMAIL"
    assert page.status == "success"


def test_analyze_page_can_render_its_pdf_page():
    image, face_bbox = sample_page()
    page = analyze_page(
        image,
        ocr=FakeOcr([email_block()]),
        faces=FakeFaces([FaceBox(bbox=face_bbox, confidence=0.99)]),
        render_pdf_page=True,
    )
    assert page.pdf_page is not None
    assert page.pdf_page.startswith(b"%PDF")
    assert page.text_anonymized is False


def test_analyze_document_builds_one_pdf_page_per_source_page():
    first, first_face = sample_page()
    second, second_face = sample_page()

    document = analyze_document(
        [first, second],
        ocr=FakeOcr([email_block()]),
        faces=FakeFaces(
            [
                FaceBox(bbox=first_face, confidence=0.9),
                FaceBox(bbox=second_face, confidence=0.9),
            ]
        ),
        output_pdf=True,
    )

    assert len(document.pages) == 2
    assert document.status == "success"
    assert document.pdf_bytes is not None
    assert document.pdf_bytes.startswith(b"%PDF")
    assert len(re.findall(rb"/Type\s*/Page[^s]", document.pdf_bytes)) == 2
    assert any("not anonymised" in warning for warning in document.warnings)


def test_pdf_text_layer_keeps_reading_order_and_line_breaks(monkeypatch):
    image, face_bbox = sample_page()
    blocks = [
        OcrBlock("Premiere ligne", BBox(10, 10, 200, 40), 0.9, "fr"),
        OcrBlock("Deuxieme ligne", BBox(10, 60, 200, 90), 0.9, "fr"),
        OcrBlock("Suite premiere", BBox(210, 10, 310, 40), 0.9, "fr"),
    ]
    captured: dict[str, str] = {}

    def fake_render_pdf(pages, **kwargs):
        captured["text"] = pages[0].text
        captured["blocks"] = pages[0].blocks
        return b"%PDF-1.4"

    monkeypatch.setattr("anonymizer.imaging.output.render_pdf", fake_render_pdf)

    document = analyze_document(
        [image],
        ocr=FakeOcr(blocks),
        faces=FakeFaces([FaceBox(bbox=face_bbox, confidence=0.99)]),
        output_pdf=True,
    )

    assert document.pdf_bytes == b"%PDF-1.4"
    assert captured["text"].splitlines() == [
        "Premiere ligne Suite premiere",
        "Deuxieme ligne",
    ]
    assert captured["blocks"] == blocks


def test_page_text_falls_back_to_raw_ocr_text_without_blocks():
    image, _ = sample_page()
    page = analyze_page(image, ocr=FakeOcr(), faces=None)
    assert page.reading.text == ""
    assert pipeline_module.page_text(page) == page.ocr.text


def test_analyze_document_requires_at_least_one_page():
    with pytest.raises(ValueError):
        analyze_document([], ocr=FakeOcr(), faces=None)


def test_pdf_render_failure_is_not_reported_as_success(monkeypatch):
    image, face_bbox = sample_page()
    monkeypatch.setattr(
        "anonymizer.imaging.output.render_pdf",
        lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError("pdf down")),
    )

    document = analyze_document(
        [image],
        ocr=FakeOcr([email_block()]),
        faces=FakeFaces([FaceBox(bbox=face_bbox, confidence=0.99)]),
        output_pdf=True,
    )

    assert document.pdf_bytes is None
    assert document.status != "success"
    assert any("PDF rendering failed" in warning for warning in document.warnings)
