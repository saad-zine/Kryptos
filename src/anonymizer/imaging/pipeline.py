"""End-to-end page pipeline: preprocess, OCR, faces, NER, blur, PDF.

Design rules:

* OCR and face detection are independent branches. A failure in one branch is
  recorded in the result and never silently discards the other branch.
* OCR boxes are always mapped back to the ORIGINAL image frame before they
  leave this module.
* Only faces are blurred. Text pixels are never modified; validation proves it.
* The page is reported ``success`` only when every requested step ran and the
  validation passed. Unresolved entities or a missing face model downgrade the
  status to ``partial``.
* No extracted text is logged or embedded in an error message.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Protocol

import numpy as np

from anonymizer.imaging.faces import FaceModelUnavailable, blur_faces
from anonymizer.imaging.mapping import build_reading_text, resolve_entities
from anonymizer.imaging.ner_adapter import NerEntity, NerService, build_request
from anonymizer.imaging.ocr_engine import OcrError
from anonymizer.imaging.preprocess import preprocess
from anonymizer.imaging.types import (
    DocumentAnalysis,
    FaceBox,
    FaceResult,
    OcrResult,
    PageAnalysis,
    ReadingText,
    Status,
)
from anonymizer.imaging.validation import ValidationResult, validate_page

TEXT_LAYER_WARNING = "PDF text layer is the raw OCR text, not anonymised"
OCR_FAILED_WARNING = "OCR failed; no text or entity was extracted"
FACE_FAILED_WARNING = "face detection failed; the page may still contain faces"
FACE_MISSING_WARNING = "face model unavailable; the page may still contain faces"
NER_FAILED_WARNING = "NER step failed; no entity was located"


class OcrService(Protocol):
    """Minimal OCR surface required by the pipeline."""

    def read(self, image: np.ndarray, transform: object | None = None) -> OcrResult:
        ...


class FaceService(Protocol):
    """Minimal face detector surface required by the pipeline."""

    def detect(self, image: np.ndarray) -> list[FaceBox]:
        ...


def _run_ocr(
    ocr: OcrService,
    processed_image: np.ndarray,
    transform: object,
) -> tuple[OcrResult, list[str]]:
    try:
        result = ocr.read(processed_image, transform=transform)
        if result.status != "success":
            return result, [OCR_FAILED_WARNING]
        return result, []
    except OcrError:
        return OcrResult(text="", status="error", error="OCR engine error"), [OCR_FAILED_WARNING]
    except Exception as exc:  # noqa: BLE001 - branch must stay isolated
        return (
            OcrResult(text="", status="error", error=type(exc).__name__),
            [OCR_FAILED_WARNING],
        )


def _run_faces(faces: FaceService | None, image: np.ndarray) -> tuple[FaceResult, list[str]]:
    if faces is None:
        return FaceResult(status="unavailable", error="no face detector configured"), [
            FACE_MISSING_WARNING
        ]
    try:
        detected = faces.detect(image)
        return FaceResult(faces=list(detected), status="success"), []
    except FaceModelUnavailable:
        return FaceResult(status="unavailable", error="YuNet model unavailable"), [
            FACE_MISSING_WARNING
        ]
    except Exception as exc:  # noqa: BLE001 - branch must stay isolated
        return FaceResult(status="error", error=type(exc).__name__), [FACE_FAILED_WARNING]


def _run_ner(
    ner: NerService | None,
    reading: ReadingText,
    ocr: OcrResult,
) -> tuple[list[NerEntity], list[str]]:
    if ner is None or not reading.text.strip():
        return [], []
    try:
        return list(ner.detect(build_request(reading, ocr.blocks))), []
    except Exception:  # noqa: BLE001 - branch must stay isolated
        return [], [NER_FAILED_WARNING]


def _aggregate_status(
    ocr: OcrResult,
    faces: FaceResult,
    ner_failed: bool,
    unresolved: int,
    validation: ValidationResult,
    has_image: bool,
) -> Status:
    if not has_image:
        return "failed"
    if validation.errors:
        return "failed"
    if ocr.status != "success" and faces.status != "success":
        return "failed"
    if (
        ocr.status != "success"
        or faces.status != "success"
        or ner_failed
        or unresolved
    ):
        return "partial"
    return "success"


def analyze_page(
    image: np.ndarray,
    *,
    ocr: OcrService,
    faces: FaceService | None,
    ner: NerService | None = None,
    index: int = 0,
    blur_style: str = "gaussian",
    blur_strength: int = 21,
    render_pdf_page: bool = False,
) -> PageAnalysis:
    """Analyse one page and return the final image plus structured metadata.

    Raises :class:`ValueError` when ``image`` is not a usable array; every
    other failure is reported in the returned :class:`PageAnalysis`.
    """
    from anonymizer.imaging.imageops import to_bgr

    original = to_bgr(image)
    height, width = original.shape[:2]
    warnings: list[str] = []

    prepared = preprocess(original)
    ocr_result, ocr_warnings = _run_ocr(ocr, prepared.image, prepared.transform)
    warnings.extend(ocr_warnings)

    face_result, face_warnings = _run_faces(faces, original)
    warnings.extend(face_warnings)

    reading = build_reading_text(ocr_result.blocks) if ocr_result.blocks else ReadingText()
    ner_entities, ner_warnings = _run_ner(ner, reading, ocr_result)
    warnings.extend(ner_warnings)
    entities = resolve_entities(ner_entities, reading, ocr_result.blocks)

    final_image = original.copy()
    if face_result.status == "success" and face_result.faces:
        try:
            final_image = blur_faces(
                original,
                face_result.faces,
                style=blur_style,
                strength=blur_strength,
            )
        except Exception as exc:  # noqa: BLE001 - never claim success after a failure
            face_result = FaceResult(
                faces=list(face_result.faces),
                status="error",
                error=type(exc).__name__,
            )
            warnings.append(FACE_FAILED_WARNING)

    validation = validate_page(
        original=original,
        final_image=final_image,
        ocr=ocr_result,
        faces=face_result.faces,
        entities=entities,
    )
    warnings.extend(validation.warnings)
    if validation.errors:
        warnings.append("quality validation failed")
    unresolved = sum(1 for entity in entities if not entity.resolved)
    status = _aggregate_status(
        ocr_result,
        face_result,
        bool(ner_warnings),
        unresolved,
        validation,
        final_image is not None,
    )

    page = PageAnalysis(
        index=index,
        width=width,
        height=height,
        ocr=ocr_result,
        faces=face_result,
        reading=reading,
        entities=entities,
        final_image=final_image,
        text_anonymized=False,
        warnings=warnings,
        status=status,
    )
    if render_pdf_page:
        page.pdf_page = _render_page(page)
    return page


def page_text(page: PageAnalysis) -> str:
    """Return the text layer for ``page``: reading order with line breaks.

    ``ocr.text`` joins every block with a space, which interleaves columns and
    loses line structure in the PDF. ``reading.text`` is rebuilt from the boxes
    (top-to-bottom, then left-to-right or right-to-left) and keeps one line per
    visual line, so it is used whenever OCR produced blocks.
    """
    reading_text = (page.reading.text or "").strip()
    return reading_text or page.ocr.text


def _render_page(page: PageAnalysis) -> bytes | None:
    """Render a single page to PDF bytes, returning ``None`` on failure."""
    from anonymizer.imaging.output import PageOutput, render_pdf

    if page.final_image is None:
        return None
    try:
        return render_pdf(
            [
                PageOutput(
                    image=page.final_image,
                    text=page_text(page),
                    index=page.index,
                    blocks=list(page.ocr.blocks),
                )
            ]
        )
    except Exception:  # noqa: BLE001 - reported through the page status
        page.warnings.append("PDF rendering failed")
        if page.status == "success":
            page.status = "partial"
        return None


def analyze_document(
    images: Sequence[np.ndarray],
    *,
    ocr: OcrService,
    faces: FaceService | None,
    ner: NerService | None = None,
    blur_style: str = "gaussian",
    blur_strength: int = 21,
    output_pdf: bool = True,
) -> DocumentAnalysis:
    """Analyse every page of an image or a scanned PDF and build one PDF."""
    if not images:
        raise ValueError("at least one page image is required")

    pages = [
        analyze_page(
            image,
            ocr=ocr,
            faces=faces,
            ner=ner,
            index=index,
            blur_style=blur_style,
            blur_strength=blur_strength,
        )
        for index, image in enumerate(images)
    ]

    document = DocumentAnalysis(pages=pages, status="success")
    for page in pages:
        if page.status != "success":
            document.status = "partial" if page.status == "partial" else "failed"
        for warning in page.warnings:
            if warning not in document.warnings:
                document.warnings.append(warning)

    if output_pdf:
        document.warnings.append(TEXT_LAYER_WARNING)
        document.pdf_bytes = _render_document(document)
        if document.pdf_bytes is None:
            document.status = "failed" if document.status == "success" else document.status
    return document


def _render_document(document: DocumentAnalysis) -> bytes | None:
    """Render every page into a single PDF, or return ``None`` on failure."""
    from anonymizer.imaging.output import PageOutput, render_pdf

    outputs: list[PageOutput] = []
    for page in document.pages:
        if page.final_image is None:
            return None
        outputs.append(
            PageOutput(
                image=page.final_image,
                text=page_text(page),
                index=page.index,
                blocks=list(page.ocr.blocks),
            )
        )
    try:
        return render_pdf(outputs)
    except Exception:  # noqa: BLE001 - reported through the document status
        document.warnings.append("PDF rendering failed")
        return None
