"""PDF output tests: one page per source, invisible OCR layer, no metadata.

The PDF is the final image plus an invisible selectable text layer aligned on
the OCR boxes. There is no transcription below the image, and the copied text
must be the raw OCR text (accents, Arabic, mixed lines, OCR mistakes included).
"""

from __future__ import annotations

import math
import re

import numpy as np
import pymupdf
import pytest

from anonymizer.imaging import output as output_module
from anonymizer.imaging.output import PAGE_SCALE, PageOutput, PdfRenderError, render_pdf
from anonymizer.imaging.types import BBox, OcrBlock


def page_image(width: int = 320, height: int = 200) -> np.ndarray:
    image = np.full((height, width, 3), 255, dtype=np.uint8)
    image[20:60, 20:120] = (40, 80, 160)
    return image


def pdf_page_count(data: bytes) -> int:
    return len(re.findall(rb"/Type\s*/Page[^s]", data))


def open_pdf(data: bytes):
    return pymupdf.open(stream=data, filetype="pdf")


def rendered_pixels(data: bytes) -> np.ndarray:
    doc = open_pdf(data)
    pixmap = doc[0].get_pixmap(dpi=72, alpha=False)
    return np.frombuffer(pixmap.samples, dtype=np.uint8).reshape(
        pixmap.height, pixmap.width, pixmap.n
    )


def test_render_pdf_returns_a_pdf_with_one_page_per_source():
    pages = [
        PageOutput(image=page_image(), text="Premiere page", index=0),
        PageOutput(image=page_image(400, 250), text="Deuxieme page", index=1),
    ]

    data = render_pdf(pages)

    assert data.startswith(b"%PDF")
    assert pdf_page_count(data) == 2
    assert b"%%EOF" in data[-32:]


def test_raw_text_is_present_in_the_pdf():
    text = "Texte brut non anonymise 12345"
    data = render_pdf([PageOutput(image=page_image(), text=text, index=0)])

    extracted = open_pdf(data)[0].get_text()
    assert text in extracted


def test_document_metadata_is_cleared():
    data = render_pdf(
        [PageOutput(image=page_image(), text="bonjour", index=0)],
        title="",
    )

    for field in (b"/Producer", b"/Creator", b"/Author", b"/Title", b"/Subject"):
        assert field not in data
    # The creation date is fixed so the PDF never leaks when it was produced.
    assert b"D:20000101000000Z" in data
    assert b"/CreationDate (D:2026" not in data


def test_empty_page_list_is_rejected():
    with pytest.raises(PdfRenderError):
        render_pdf([])


def test_empty_image_is_rejected():
    with pytest.raises(PdfRenderError):
        render_pdf([PageOutput(image=np.zeros((0, 0, 3), dtype=np.uint8), text="x")])


def test_invalid_image_quality_is_rejected():
    with pytest.raises(ValueError):
        render_pdf([PageOutput(image=page_image(), text="x")], image_quality=0)


def test_multiline_text_is_wrapped_without_error():
    text = "\n".join(["ligne " * 20 for _ in range(5)])
    data = render_pdf([PageOutput(image=page_image(), text=text)])
    assert data.startswith(b"%PDF")


def test_custom_missing_font_is_reported():
    with pytest.raises(PdfRenderError):
        render_pdf(
            [PageOutput(image=page_image(), text="x")],
            font_path="Z:/definitely/missing/font.ttf",
        )


def test_non_latin_text_requires_a_unicode_font(monkeypatch):
    monkeypatch.delenv(output_module.PDF_FONT_ENV, raising=False)
    monkeypatch.setattr(output_module, "FONT_CANDIDATES", ())

    with pytest.raises(PdfRenderError):
        render_pdf([PageOutput(image=page_image(), text="مرحبا")])


def test_non_latin_text_renders_when_a_unicode_font_exists(monkeypatch):
    from pathlib import Path

    monkeypatch.delenv(output_module.PDF_FONT_ENV, raising=False)
    available = [
        name for name in output_module.FONT_CANDIDATES if Path(name).exists()
    ]
    if not available:
        pytest.skip("no Unicode font available on this machine")
    monkeypatch.setattr(output_module, "FONT_CANDIDATES", tuple(available))

    data = render_pdf([PageOutput(image=page_image(), text="مرحبا بكم")])
    assert data.startswith(b"%PDF")
    assert open_pdf(data)[0].get_text().strip() == "مرحبا بكم"


def test_page_is_only_the_processed_image_with_an_invisible_overlay():
    image = page_image()
    block = OcrBlock(
        text="Texte visible conservé",
        bbox=BBox(20, 20, 250, 48),
        confidence=0.95,
        language="fr",
    )
    with_text = render_pdf([PageOutput(image=image, index=0, blocks=[block])])
    without_text = render_pdf([PageOutput(image=image, index=0)])

    doc = open_pdf(with_text)
    page = doc[0]
    assert page.rect.width == pytest.approx(image.shape[1] * PAGE_SCALE)
    assert page.rect.height == pytest.approx(image.shape[0] * PAGE_SCALE)
    assert len(page.get_images()) == 1
    # render mode 3 paints no ink: pixels are identical to the image-only PDF.
    assert np.array_equal(rendered_pixels(with_text), rendered_pixels(without_text))


def test_blocks_are_extracted_exactly_in_logical_order():
    blocks = [
        OcrBlock(
            text="Célia Naudin - Chargée de communication",
            bbox=BBox(20, 20, 300, 50),
            confidence=0.95,
            language="fr",
        ),
        OcrBlock(
            text="Email: jean@example.com",
            bbox=BBox(20, 60, 280, 90),
            confidence=0.95,
            language="en",
        ),
        OcrBlock(
            text="مرحبا بكم في المغرب",
            bbox=BBox(20, 100, 220, 130),
            confidence=0.9,
            language="ar",
        ),
        OcrBlock(
            text="المكتب 2026 شارع محمد الخامس",
            bbox=BBox(20, 140, 300, 170),
            confidence=0.9,
            language="ar",
        ),
    ]
    data = render_pdf([PageOutput(image=page_image(360, 220), blocks=blocks)])

    extracted = open_pdf(data)[0].get_text()
    assert extracted == "\n".join(block.text for block in blocks) + "\n"


@pytest.mark.parametrize(
    "text",
    [
        "Célia Naudin - Chargée de communication",
        "Hello world, contact hello@example.com 123-456",
        "مرحبا بكم في المغرب",
        "مرحبا 123 ABC",
        "المكتب 2026 شارع محمد الخامس",
        "Ligne avec communicalion et Chorgée (erreurs OCR conservées)",
    ],
)
def test_block_text_round_trips_unmodified(text):
    block = OcrBlock(
        text=text,
        bbox=BBox(20, 30, 330, 62),
        confidence=0.9,
        language="ar" if any("\u0600" <= c <= "\u06ff" for c in text) else "fr",
    )
    data = render_pdf([PageOutput(image=page_image(360, 120), blocks=[block])])

    assert open_pdf(data)[0].get_text().strip() == text


def test_selection_copies_the_ocr_text_and_boxes_align_with_ocr_boxes():
    image = page_image(420, 180)
    blocks = [
        OcrBlock("Célia Naudin", BBox(24, 20, 180, 48), 0.95, "fr"),
        OcrBlock("مرحبا بكم", BBox(24, 70, 170, 98), 0.9, "ar"),
        OcrBlock("Chargée de communication", BBox(24, 120, 360, 148), 0.9, "fr"),
    ]
    data = render_pdf([PageOutput(image=image, blocks=blocks)])
    page = open_pdf(data)[0]

    selection = page.get_text_selection(
        pymupdf.Point(0, 0),
        pymupdf.Point(page.rect.width, page.rect.height),
        textpage=page.get_textpage(),
    )
    for block in blocks:
        assert block.text in selection
    assert selection.strip().splitlines() == [block.text for block in blocks]

    spans = [
        (span["text"], pymupdf.Rect(span["bbox"]))
        for block in page.get_text("dict")["blocks"]
        for line in block.get("lines", [])
        for span in line["spans"]
    ]
    for block in blocks:
        match = [rect for text, rect in spans if text == block.text]
        assert match, f"no PDF span for OCR block: {block.text}"
        rect = match[0]
        expected = pymupdf.Rect(
            block.bbox.x1 * PAGE_SCALE,
            block.bbox.y1 * PAGE_SCALE,
            block.bbox.x2 * PAGE_SCALE,
            block.bbox.y2 * PAGE_SCALE,
        )
        intersection = rect & expected
        assert intersection.get_area() / expected.get_area() > 0.8
        assert rect.x0 == pytest.approx(expected.x0, abs=1.0)
        assert rect.x1 == pytest.approx(expected.x1, abs=1.0)


@pytest.mark.parametrize("angle", [12.0, -12.0, 30.0])
def test_rotated_blocks_keep_orientation_and_bbox(angle):
    image = page_image(460, 260)
    block = OcrBlock(
        text="Rotated OCR text 2026",
        bbox=BBox(140, 80, 380, 170),
        confidence=0.9,
        language="en",
        orientation=angle,
    )
    data = render_pdf([PageOutput(image=image, blocks=[block])])
    page = open_pdf(data)[0]

    assert page.get_text().strip() == block.text
    line = next(
        line
        for text_block in page.get_text("dict")["blocks"]
        for line in text_block.get("lines", [])
    )
    direction = line["dir"]
    theta = math.radians(angle)
    assert direction[0] == pytest.approx(math.cos(theta), abs=0.03)
    assert direction[1] == pytest.approx(-math.sin(theta), abs=0.03)
    span_rect = pymupdf.Rect(line["bbox"])
    expected = pymupdf.Rect(
        block.bbox.x1 * PAGE_SCALE,
        block.bbox.y1 * PAGE_SCALE,
        block.bbox.x2 * PAGE_SCALE,
        block.bbox.y2 * PAGE_SCALE,
    )
    intersection = span_rect & expected
    assert intersection.get_area() / expected.get_area() > 0.75
