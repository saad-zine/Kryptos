"""Render the anonymised page as a single, searchable PDF page.

Each source page becomes one PDF page that is visually the final image (faces
blurred, text pixels untouched). Every OCR block is then placed on top of that
image as a *real but invisible* PDF text object (render mode 3), at the
position, size and orientation of its bounding box in the original image
frame. The result looks like the input document, while its text can be
selected, copied and searched in place. There is no visible transcription
below the image.

Logical text fidelity
---------------------
The invisible glyphs are ASCII placeholders stretched over the OCR box; each
placeholder is wrapped in a PDF marked-content span whose ``/ActualText`` is
the exact OCR string encoded as UTF-16BE. PDF readers that honour ActualText
(MuPDF, PDFium, Acrobat, pdf.js) return the original Unicode text when the
layer is extracted or copied, in logical order, including RTL Arabic and
mixed Arabic/Latin/digit lines. The placeholders only give the layer its
geometry, so they never alter the visible image (the text is invisible).

The text is intentionally NOT anonymised at this stage: the project's NER
model is not connected yet, and the caller is told so through
``PageAnalysis.text_anonymized``.

PDF metadata is cleared and images are re-encoded to JPEG, which drops EXIF.
"""

from __future__ import annotations

import math
import os
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from io import BytesIO
from pathlib import Path

import cv2
import numpy as np
from fpdf import FPDF
from fpdf.enums import TextMode

from anonymizer.imaging.language import is_rtl_text
from anonymizer.imaging.types import OcrBlock

PDF_FONT_ENV = "ANONYMIZER_PDF_FONT"
FONT_CANDIDATES: tuple[str, ...] = (
    "C:/Windows/Fonts/arial.ttf",
    "C:/Windows/Fonts/segoeui.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/noto/NotoSansArabic-Regular.ttf",
)
MARGIN = 24.0
FONT_SIZE = 10.0
LINE_HEIGHT = 14.0
# CSS px to PDF points (96 dpi -> 72 dpi). Keeping this uniform preserves the
# exact aspect ratio of every source image.
PAGE_SCALE = 0.75
MAX_PAGE_SIDE = 14_000.0
# Kept for callers importing the old limit.
MAX_PAGE_HEIGHT = MAX_PAGE_SIDE
MAX_PAGE_WIDTH = 595.0
TEXT_HEIGHT_RATIO = 0.85
TEXT_BASELINE_RATIO = 0.82
MIN_FONT_SIZE = 1.0
MIN_STRETCH = 10.0
MAX_STRETCH = 1000.0
FIXED_CREATION_DATE = datetime(2000, 1, 1, tzinfo=UTC)


class PdfRenderError(RuntimeError):
    """Raised when the PDF cannot be produced; the message never contains text."""


@dataclass
class PageOutput:
    """One page to render: the final image and its OCR blocks."""

    image: np.ndarray
    text: str = ""
    index: int = 0
    blocks: list[OcrBlock] = field(default_factory=list)


def _resolve_font(font_path: str | Path | None = None) -> Path | None:
    candidate = font_path or os.getenv(PDF_FONT_ENV)
    if candidate:
        path = Path(candidate)
        if not path.exists():
            raise PdfRenderError(f"PDF font not found: {path}")
        return path
    for name in FONT_CANDIDATES:
        path = Path(name)
        if path.exists():
            return path
    return None


def _encode_jpeg(image: np.ndarray, quality: int) -> bytes:
    ok, buffer = cv2.imencode(".jpg", image, [int(cv2.IMWRITE_JPEG_QUALITY), int(quality)])
    if not ok:
        raise PdfRenderError("could not encode the page image")
    return buffer.tobytes()


def _contains_non_latin1(text: str) -> bool:
    return any(ord(character) > 0xFF for character in text)


def _all_text(pages: Sequence[PageOutput]) -> str:
    pieces: list[str] = []
    for page in pages:
        for block in page.blocks:
            pieces.append(block.text or "")
        if page.text:
            pieces.append(page.text)
    return "".join(pieces)


def _actual_text_marker(text: str) -> str:
    """Return a PDF marked-content BDC using ``/ActualText`` for ``text``.

    Hex UTF-16BE with a BOM round-trips every Unicode code point (Arabic,
    accents, punctuation, spaces) without escaping ambiguity.
    """
    encoded = text.encode("utf-16-be")
    return f"/Span << /ActualText <FEFF{encoded.hex().upper()}> >> BDC"


def _ordered_blocks(blocks: Sequence[OcrBlock]) -> list[OcrBlock]:
    """Sort blocks in reading order before emitting the invisible text layer."""
    if not blocks:
        return []
    heights = [block.bbox.height for block in blocks if block.bbox.height > 0]
    typical = max(4.0, float(np.median(heights))) if heights else 4.0

    def key(block: OcrBlock) -> tuple[float, float]:
        row = round(block.bbox.center[1] / typical)
        x = -block.bbox.x2 if is_rtl_text(block.text) else block.bbox.x1
        return (row, x)

    return sorted(blocks, key=key)


def _page_scale(width: int, height: int) -> float:
    scale = PAGE_SCALE
    longest = max(width, height)
    if longest * scale > MAX_PAGE_SIDE:
        scale = MAX_PAGE_SIDE / longest
    return scale


def _block_dimensions(block: OcrBlock, scale: float) -> tuple[float, float]:
    """Approximate the unrotated (line width, line height) in PDF points.

    The OCR bbox is the axis-aligned box of a rectangle rotated by
    ``orientation``. Inverting the rotation projection recovers the line size
    unless the angle is close to 45 degrees (then the inverse is ill-conditioned
    and the bbox dimensions are used as a safe approximation).
    """
    bbox_w = block.bbox.width * scale
    bbox_h = block.bbox.height * scale
    angle = math.radians(block.orientation)
    cos_a = abs(math.cos(angle))
    sin_a = abs(math.sin(angle))
    det = cos_a * cos_a - sin_a * sin_a
    if abs(det) > 0.15:
        line_w = (bbox_w * cos_a - bbox_h * sin_a) / det
        line_h = (bbox_h * cos_a - bbox_w * sin_a) / det
        if line_w > 0 and line_h > 0:
            return line_w, line_h
    if sin_a > cos_a:
        return max(bbox_h, 1.0), max(bbox_w, 1.0)
    return max(bbox_w, 1.0), max(bbox_h, 1.0)


def _set_font(pdf: FPDF, family: str, size: float) -> None:
    pdf.set_font(family, size=max(MIN_FONT_SIZE, size))


def _fit_text_width(pdf: FPDF, text: str, target_width: float) -> float:
    """Return a horizontal stretch percentage that fits ``target_width``."""
    pdf.set_stretching(100)
    natural = pdf.get_string_width(text)
    if natural <= 0:
        return 100.0
    stretch = 100.0 * target_width / natural
    return min(MAX_STRETCH, max(MIN_STRETCH, stretch))


def _draw_invisible_span(
    pdf: FPDF,
    text: str,
    placeholder: str,
    *,
    x: float,
    baseline: float,
    pivot_x: float | None = None,
    pivot_y: float | None = None,
    orientation: float = 0.0,
    stretch: float = 100.0,
) -> None:
    """Draw one invisible placeholder span with its exact logical actual text."""
    pdf.set_stretching(stretch)
    pdf._out(_actual_text_marker(text))
    if pivot_x is None or pivot_y is None or abs(orientation) < 0.01:
        pdf.text(x, baseline, placeholder)
    else:
        with pdf.rotation(orientation, x=pivot_x, y=pivot_y):
            pdf.text(x, baseline, placeholder)
    pdf._out("EMC")
    pdf.set_stretching(100)


def _draw_block(
    pdf: FPDF,
    block: OcrBlock,
    *,
    family: str,
    scale: float,
    page_height: float,
) -> None:
    text = block.text
    if not text.strip():
        return
    bbox = block.bbox
    center_x = (bbox.x1 + bbox.x2) / 2.0 * scale
    center_y = (bbox.y1 + bbox.y2) / 2.0 * scale

    line_w, line_h = _block_dimensions(block, scale)
    font_size = max(MIN_FONT_SIZE, line_h * TEXT_HEIGHT_RATIO)
    _set_font(pdf, family, font_size)
    # Placeholders are invisible; they only carry the geometry of the line.
    # One glyph per character keeps word sub-boxes proportional to the OCR
    # text and gives a stable selection target covering the whole line.
    placeholder = "M" * max(1, min(len(text), 4000))
    stretch = _fit_text_width(pdf, placeholder, line_w)

    start_x = center_x - line_w / 2.0
    baseline = center_y + (TEXT_BASELINE_RATIO - 0.5) * line_h
    if abs(block.orientation) < 0.01:
        if baseline > page_height:
            baseline = page_height - 0.5
        _draw_invisible_span(
            pdf,
            text,
            placeholder,
            x=start_x,
            baseline=baseline,
            stretch=stretch,
        )
        return
    _draw_invisible_span(
        pdf,
        text,
        placeholder,
        x=start_x,
        baseline=baseline,
        pivot_x=center_x,
        pivot_y=center_y,
        orientation=block.orientation,
        stretch=stretch,
    )


def _draw_fallback_text(
    pdf: FPDF,
    text: str,
    *,
    family: str,
    page_width: float,
) -> None:
    """Place invisible actual text when no blocks were provided (legacy callers).

    The text is never drawn visibly under the image; each paragraph becomes
    one invisible placeholder line carrying the exact paragraph as ActualText.
    """
    if not text.strip():
        return
    content_width = max(20.0, page_width - 2.0 * MARGIN)
    _set_font(pdf, family, FONT_SIZE)
    pdf.set_stretching(100)
    baseline = MARGIN + FONT_SIZE
    for paragraph in text.split("\n"):
        if not paragraph:
            baseline += LINE_HEIGHT
            continue
        placeholder = "M" * max(1, min(len(paragraph), 4000))
        natural = pdf.get_string_width(placeholder)
        stretch = 100.0
        if natural > content_width:
            stretch = max(MIN_STRETCH, 100.0 * content_width / natural)
        _draw_invisible_span(
            pdf,
            paragraph,
            placeholder,
            x=MARGIN,
            baseline=baseline,
            stretch=stretch,
        )
        baseline += LINE_HEIGHT


def render_pdf(
    pages: list[PageOutput],
    *,
    title: str = "",
    font_path: str | Path | None = None,
    image_quality: int = 85,
) -> bytes:
    """Render ``pages`` and return the PDF bytes.

    One :class:`PageOutput` produces one PDF page: the final image fills the
    page and OCR blocks are overlaid as invisible, selectable text. Raises
    :class:`PdfRenderError` when the page cannot be rendered, so the pipeline
    can report a partial result instead of a false success.
    """
    if not pages:
        raise PdfRenderError("no pages to render")
    if not 1 <= image_quality <= 100:
        raise ValueError("image_quality must be between 1 and 100")

    pdf = FPDF(unit="pt")
    pdf.set_auto_page_break(False)
    pdf.compress = False
    pdf.set_creation_date(FIXED_CREATION_DATE)
    pdf.set_title(title)
    pdf.set_author("")
    pdf.set_creator("")
    pdf.set_producer("")
    pdf.set_subject("")

    font = _resolve_font(font_path)
    font_family = "Helvetica"
    if font is not None:
        pdf.add_font("Body", "", str(font))
        font_family = "Body"

    if _contains_non_latin1(_all_text(pages)) and font is None:
        raise PdfRenderError(
            f"a Unicode font is required for this text; set {PDF_FONT_ENV}"
        )

    pdf.text_mode = TextMode.INVISIBLE

    for page in pages:
        image = page.image
        if not isinstance(image, np.ndarray) or image.size == 0:
            raise PdfRenderError("empty page image")
        height, width = image.shape[:2]
        if width <= 0 or height <= 0:
            raise PdfRenderError("empty page image")

        scale = _page_scale(width, height)
        page_width = width * scale
        page_height = height * scale

        pdf.add_page(format=(page_width, page_height))
        pdf.image(
            BytesIO(_encode_jpeg(image, image_quality)),
            x=0,
            y=0,
            w=page_width,
            h=page_height,
        )

        if page.blocks:
            for block in _ordered_blocks(page.blocks):
                _draw_block(
                    pdf,
                    block,
                    family=font_family,
                    scale=scale,
                    page_height=page_height,
                )
        elif page.text:
            _draw_fallback_text(
                pdf,
                page.text,
                family=font_family,
                page_width=page_width,
            )

    return bytes(pdf.output())
