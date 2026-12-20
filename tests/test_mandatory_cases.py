"""Mandatory end-to-end cases for the image -> anonymised PDF feature.

Each case uses a synthetic page with real rendered FR/EN/AR text, one or more
"person" regions (high-contrast faces), deterministic face boxes and the OCR
text/blocks that the corresponding OCR output would provide. The byte-for-byte
text round-trip, face blur, invisible selectable layer, alignment, CLI output
and HTTP download are all checked for every required combination:

* person + French text
* person + Arabic text
* person + English text
* several faces + several text blocks
* blocks with different orientations
"""

from __future__ import annotations

import math
from pathlib import Path

import cv2
import numpy as np
import pymupdf
import pytest
from fastapi.testclient import TestClient

from anonymizer.api.app import create_app
from anonymizer.imaging import cli
from anonymizer.imaging.ner_adapter import NullNerAdapter
from anonymizer.imaging.output import PAGE_SCALE
from anonymizer.imaging.pipeline import analyze_document
from anonymizer.imaging.types import BBox, FaceBox, OcrBlock, OcrResult


class StaticOcr:
    def __init__(self, blocks: list[OcrBlock]):
        self.blocks = list(blocks)

    def read(self, image, transform=None) -> OcrResult:
        return OcrResult(
            text=" ".join(block.text for block in self.blocks),
            blocks=list(self.blocks),
            languages=sorted({block.language for block in self.blocks}),
            status="success",
        )


class StaticFaces:
    def __init__(self, faces: list[FaceBox]):
        self.faces = list(faces)

    def detect(self, image) -> list[FaceBox]:
        return list(self.faces)


def render_text_page(
    width: int,
    height: int,
    lines: list[tuple[str, tuple[float, float, float, float], bool]],
) -> tuple[np.ndarray, list[BBox]]:
    """Render shaped text lines and return the BGR page plus glyph boxes."""
    doc = pymupdf.open()
    page = doc.new_page(width=width, height=height)
    for text, rect, rtl in lines:
        direction = "rtl" if rtl else "ltr"
        css = (
            f"* {{font-family: sans-serif; font-size: 28px; color: #111; "
            f"direction: {direction};}}"
        )
        page.insert_htmlbox(pymupdf.Rect(*rect), text, css=css)

    data = page.get_text("dict")
    boxes: list[BBox] = []
    for _, rect, _ in lines:
        _, y0, _, y1 = rect
        pieces: list[pymupdf.Rect] = []
        for block in data["blocks"]:
            for line in block.get("lines", []):
                for span in line["spans"]:
                    span_rect = pymupdf.Rect(span["bbox"])
                    center_y = (span_rect.y0 + span_rect.y1) / 2.0
                    if y0 - 15 <= center_y <= y1 + 15:
                        pieces.append(span_rect)
        assert pieces, "render_text_page produced no glyphs for a line"
        union = pieces[0]
        for piece in pieces[1:]:
            union |= piece
        boxes.append(BBox.from_floats(union.x0, union.y0, union.x1, union.y1))

    pixmap = page.get_pixmap(alpha=False)
    rgb = np.frombuffer(pixmap.samples, dtype=np.uint8).reshape(
        pixmap.height, pixmap.width, pixmap.n
    )
    return cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR), boxes


def draw_face(image: np.ndarray, bbox: BBox) -> None:
    """Paint a high-contrast stylised person inside ``bbox``."""
    x1, y1, x2, y2 = bbox.x1, bbox.y1, bbox.x2, bbox.y2
    width, height = x2 - x1, y2 - y1
    cv2.rectangle(image, (x1, y1), (x2 - 1, y2 - 1), (60, 90, 160), -1)
    center = (x1 + width // 2, y1 + int(height * 0.55))
    axes = (int(width * 0.30), int(height * 0.34))
    cv2.ellipse(image, center, axes, 0, 0, 360, (170, 200, 235), -1)
    cv2.ellipse(
        image,
        (center[0], center[1] - int(height * 0.25)),
        (int(width * 0.34), int(height * 0.22)),
        0,
        180,
        360,
        (25, 25, 30),
        -1,
    )
    eye_y = center[1] - int(height * 0.04)
    for offset in (-int(width * 0.12), int(width * 0.12)):
        cv2.circle(image, (center[0] + offset, eye_y), max(3, width // 28), (15, 15, 15), -1)
    cv2.ellipse(
        image,
        (center[0], center[1] + int(height * 0.18)),
        (int(width * 0.14), int(height * 0.08)),
        0,
        0,
        180,
        (40, 40, 120),
        max(2, width // 40),
    )


def _ocr_block(
    text: str,
    bbox: BBox,
    language: str,
    orientation: float = 0.0,
    confidence: float = 0.95,
) -> OcrBlock:
    return OcrBlock(
        text=text,
        bbox=bbox,
        confidence=confidence,
        language=language,
        orientation=orientation,
    )


def _png_bytes(image: np.ndarray) -> bytes:
    ok, buffer = cv2.imencode(".png", image)
    assert ok
    return buffer.tobytes()


def _assert_pdf_opens_and_matches(
    data: bytes,
    *,
    image: np.ndarray,
    blocks: list[OcrBlock],
    faces: list[FaceBox],
) -> None:
    assert data.startswith(b"%PDF")
    doc = pymupdf.open(stream=data, filetype="pdf")
    assert doc.page_count == 1
    page = doc[0]
    height, width = image.shape[:2]
    scale = PAGE_SCALE
    assert page.rect.width == pytest.approx(width * scale)
    assert page.rect.height == pytest.approx(height * scale)
    assert len(page.get_images()) == 1

    extracted = page.get_text()
    selection = page.get_text_selection(
        pymupdf.Point(0, 0),
        pymupdf.Point(page.rect.width, page.rect.height),
        textpage=page.get_textpage(),
    )
    for block in blocks:
        assert block.text in extracted
        assert block.text in selection

    # Every OCR block has an invisible PDF span aligned on its original bbox.
    spans: list[tuple[str, pymupdf.Rect, tuple[float, float]]] = []
    for text_block in page.get_text("dict")["blocks"]:
        for line in text_block.get("lines", []):
            for span in line["spans"]:
                spans.append((span["text"], pymupdf.Rect(span["bbox"]), tuple(line["dir"])))
    for block in blocks:
        match = next((item for item in spans if item[0] == block.text), None)
        assert match is not None, f"missing PDF span for {block.text!r}"
        _, rect, direction = match
        expected = pymupdf.Rect(
            block.bbox.x1 * scale,
            block.bbox.y1 * scale,
            block.bbox.x2 * scale,
            block.bbox.y2 * scale,
        )
        intersection = rect & expected
        assert intersection.get_area() / expected.get_area() > 0.70
        if abs(block.orientation) < 0.01:
            assert rect.x0 == pytest.approx(expected.x0, abs=1.5)
            assert rect.x1 == pytest.approx(expected.x1, abs=1.5)
        else:
            theta = math.radians(block.orientation)
            assert direction[0] == pytest.approx(math.cos(theta), abs=0.05)
            assert direction[1] == pytest.approx(-math.sin(theta), abs=0.05)

    # The PDF contains the blurred faces, not the original faces: rendering
    # differs inside face boxes and matches the source away from them.
    pixmap = page.get_pixmap(dpi=96, alpha=False)
    rendered = cv2.cvtColor(
        np.frombuffer(pixmap.samples, dtype=np.uint8).reshape(
            pixmap.height, pixmap.width, pixmap.n
        ),
        cv2.COLOR_RGB2BGR,
    )
    resized = cv2.resize(image, (rendered.shape[1], rendered.shape[0]))
    for face in faces:
        x1 = int(face.bbox.x1 * rendered.shape[1] / width)
        y1 = int(face.bbox.y1 * rendered.shape[0] / height)
        x2 = int(face.bbox.x2 * rendered.shape[1] / width)
        y2 = int(face.bbox.y2 * rendered.shape[0] / height)
        assert not np.array_equal(
            rendered[y1:y2, x1:x2],
            resized[y1:y2, x1:x2],
        )


def _run_pipeline_and_check(
    tmp_path,
    image: np.ndarray,
    blocks: list[OcrBlock],
    faces: list[FaceBox],
    *,
    languages: tuple[str, ...] = ("fr", "en", "ar"),
) -> None:
    ocr = StaticOcr(blocks)
    detector = StaticFaces(faces)

    document = analyze_document(
        [image],
        ocr=ocr,
        faces=detector,
        ner=NullNerAdapter(),
        output_pdf=True,
    )
    assert document.status == "success"
    assert document.pdf_bytes is not None
    assert any("not anonymised" in warning for warning in document.warnings)

    page = document.pages[0]
    final_image = page.final_image
    assert final_image is not None
    assert final_image.shape == image.shape

    # Faces are blurred; text pixels are conserved exactly.
    changed = np.any(final_image != image, axis=2)
    face_mask = np.zeros(image.shape[:2], dtype=bool)
    for face in faces:
        bbox = face.bbox.clamp(image.shape[1], image.shape[0])
        face_mask[bbox.y1 : bbox.y2, bbox.x1 : bbox.x2] = True
        region = final_image[bbox.y1 : bbox.y2, bbox.x1 : bbox.x2].astype(np.int16)
        before = image[bbox.y1 : bbox.y2, bbox.x1 : bbox.x2].astype(np.int16)
        assert np.abs(region - before).mean() > 2.0
    assert not changed[~face_mask].any()
    for block in blocks:
        bbox = block.bbox
        region = (slice(bbox.y1, bbox.y2), slice(bbox.x1, bbox.x2))
        assert np.array_equal(final_image[region], image[region])
        assert not face_mask[region].any()

    _assert_pdf_opens_and_matches(
        document.pdf_bytes, image=image, blocks=blocks, faces=faces
    )

    # CLI path: write the image, invoke the CLI and open the written PDF.
    source_path = tmp_path / "source.png"
    output_path = tmp_path / "out.pdf"
    source_path.write_bytes(_png_bytes(image))
    code, messages = cli.run(
        source_path,
        output_path,
        ocr=ocr,
        faces=detector,
        ner=NullNerAdapter(),
        languages=languages,
        ner_choice="none",
    )
    assert code == cli.EXIT_SUCCESS, messages
    cli_pdf = output_path.read_bytes()
    _assert_pdf_opens_and_matches(cli_pdf, image=image, blocks=blocks, faces=faces)

    # API path: the response is a downloadable PDF and reopens identically.
    client = TestClient(
        create_app(ocr=ocr, faces=detector, ner=NullNerAdapter(), allowed_origins=["*"])
    )
    response = client.post(
        "/analyze",
        files={"file": ("source.png", _png_bytes(image), "image/png")},
        data={"languages": ",".join(languages)},
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    assert response.headers["x-anonymizer-status"] == "success"
    assert response.headers["x-anonymizer-faces"] == str(len(faces))
    assert "attachment" in response.headers["content-disposition"]
    _assert_pdf_opens_and_matches(
        response.content, image=image, blocks=blocks, faces=faces
    )


def test_person_with_french_text(tmp_path):
    text = "Célia Naudin - Chargée de communication"
    image, boxes = render_text_page(600, 360, [(text, (30, 30, 570, 90), False)])
    face = BBox(40, 220, 170, 340)
    draw_face(image, face)
    blocks = [_ocr_block(text, boxes[0], "fr")]

    _run_pipeline_and_check(
        tmp_path,
        image,
        blocks,
        [FaceBox(bbox=face, confidence=0.99)],
        languages=("fr", "en"),
    )


def test_person_with_arabic_text(tmp_path):
    lines = [
        ("مرحبا بكم في المغرب", (30, 30, 570, 90), True),
        ("المكتب 2026 شارع محمد الخامس", (30, 110, 570, 170), True),
    ]
    image, boxes = render_text_page(600, 380, lines)
    face = BBox(420, 230, 550, 360)
    draw_face(image, face)
    blocks = [
        _ocr_block(lines[0][0], boxes[0], "ar"),
        _ocr_block(lines[1][0], boxes[1], "ar"),
    ]

    _run_pipeline_and_check(
        tmp_path,
        image,
        blocks,
        [FaceBox(bbox=face, confidence=0.99)],
        languages=("ar",),
    )


def test_person_with_english_text(tmp_path):
    text = "Hello world, contact hello@example.com"
    image, boxes = render_text_page(620, 360, [(text, (30, 30, 590, 90), False)])
    face = BBox(40, 220, 170, 340)
    draw_face(image, face)
    blocks = [_ocr_block(text, boxes[0], "en")]

    _run_pipeline_and_check(
        tmp_path,
        image,
        blocks,
        [FaceBox(bbox=face, confidence=0.99)],
        languages=("en",),
    )


def test_several_faces_and_several_blocks(tmp_path):
    lines = [
        ("Kevin Martin", (300, 30, 580, 80), False),
        ("Chargé de projet", (300, 90, 580, 140), False),
        ("مرحبا بكم", (300, 150, 580, 200), True),
        ("Contact: kevin.martin@example.com", (30, 150, 270, 200), False),
    ]
    image, boxes = render_text_page(620, 420, lines)
    faces = [BBox(40, 260, 170, 390), BBox(440, 260, 570, 390)]
    for face in faces:
        draw_face(image, face)
    blocks = [
        _ocr_block(lines[0][0], boxes[0], "en"),
        _ocr_block(lines[1][0], boxes[1], "fr"),
        _ocr_block(lines[2][0], boxes[2], "ar"),
        _ocr_block(lines[3][0], boxes[3], "en"),
    ]

    _run_pipeline_and_check(
        tmp_path,
        image,
        blocks,
        [FaceBox(bbox=face, confidence=0.98) for face in faces],
    )


def test_blocks_with_different_orientations(tmp_path):
    # Draw the visible text on rotated patches, then record the same angle on
    # each OCR block. PIL rotates counter-clockwise for positive angles.
    from PIL import Image, ImageDraw, ImageFont

    base = Image.new("RGB", (660, 440), (255, 255, 255))
    face = BBox(470, 250, 600, 380)
    font = None
    for font_path in (
        "C:/Windows/Fonts/arial.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/System/Library/Fonts/Supplemental/Arial.ttf",
    ):
        if Path(font_path).exists():
            font = ImageFont.truetype(font_path, 28)
            break
    if font is None:
        font = ImageFont.load_default(size=28)
    blocks: list[OcrBlock] = []
    specs = [
        ("Rapport annuel 2026", 12.0, (30, 40), "fr"),
        ("English summary", -14.0, (40, 250), "en"),
    ]
    for text, angle, position, language in specs:
        patch = Image.new("RGBA", (420, 60), (255, 255, 255, 0))
        patch_draw = ImageDraw.Draw(patch)
        patch_draw.text((8, 10), text, font=font, fill=(20, 20, 20, 255))
        rotated = patch.rotate(angle, expand=True, resample=Image.Resampling.BICUBIC)
        x, y = position
        base.paste(rotated, (x, y), rotated)
        alpha_box = rotated.getbbox()
        assert alpha_box is not None
        bbox = BBox.from_floats(
            x + alpha_box[0], y + alpha_box[1], x + alpha_box[2], y + alpha_box[3]
        )
        blocks.append(_ocr_block(text, bbox, language, orientation=angle))

    image = cv2.cvtColor(np.array(base), cv2.COLOR_RGB2BGR)
    draw_face(image, face)

    _run_pipeline_and_check(
        tmp_path,
        image,
        blocks,
        [FaceBox(bbox=face, confidence=0.99)],
    )
