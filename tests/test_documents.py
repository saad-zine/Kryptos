"""Input decoding tests: images (EXIF-aware) and multi-page PDFs."""

from __future__ import annotations

import cv2
import numpy as np
import pytest

from anonymizer.imaging.documents import DocumentReadError, load_page_images
from anonymizer.imaging.output import PageOutput, render_pdf


def test_png_is_loaded_as_bgr(tmp_path):
    bgr = np.zeros((40, 60, 3), dtype=np.uint8)
    bgr[:, :] = (10, 20, 200)  # BGR blue-ish
    path = tmp_path / "page.png"
    cv2.imwrite(str(path), bgr)

    pages = load_page_images(path)

    assert len(pages) == 1
    assert pages[0].shape == (40, 60, 3)
    assert tuple(int(v) for v in pages[0][20, 30]) == (10, 20, 200)


def test_jpeg_exif_orientation_is_applied(tmp_path):
    from PIL import Image

    path = tmp_path / "rotated.jpg"
    image = Image.new("RGB", (30, 10), (255, 0, 0))
    exif = Image.Exif()
    exif[274] = 6  # rotate 90 degrees clockwise on display
    image.save(path, format="JPEG", exif=exif)

    pages = load_page_images(path)

    assert pages[0].shape[:2] == (30, 10)  # width 10, height 30 after rotation


def test_multipage_pdf_keeps_page_count_and_order(tmp_path):
    page_one = np.full((100, 150, 3), 255, dtype=np.uint8)
    page_two = np.full((100, 150, 3), 0, dtype=np.uint8)
    data = render_pdf(
        [
            PageOutput(image=page_one, text="page one", index=0),
            PageOutput(image=page_two, text="page two", index=1),
        ]
    )
    path = tmp_path / "scan.pdf"
    path.write_bytes(data)

    pages = load_page_images(path, dpi=72)

    assert len(pages) == 2
    assert pages[0].shape[2] == 3
    assert pages[1].shape[2] == 3
    # First source page was white, second dark: order must be preserved.
    assert pages[0].mean() > 180
    assert pages[0].mean() - pages[1].mean() > 50


def test_missing_file_is_reported(tmp_path):
    with pytest.raises(DocumentReadError):
        load_page_images(tmp_path / "missing.png")


def test_unsupported_suffix_is_rejected(tmp_path):
    path = tmp_path / "notes.txt"
    path.write_text("hello", encoding="utf-8")
    with pytest.raises(DocumentReadError):
        load_page_images(path)


def test_corrupted_image_is_reported(tmp_path):
    path = tmp_path / "broken.png"
    path.write_bytes(b"this is not an image")
    with pytest.raises(DocumentReadError):
        load_page_images(path)


def test_corrupted_pdf_is_reported(tmp_path):
    path = tmp_path / "broken.pdf"
    path.write_bytes(b"this is not a pdf")
    with pytest.raises(DocumentReadError):
        load_page_images(path)


def test_invalid_dpi_is_rejected(tmp_path):
    with pytest.raises(ValueError):
        load_page_images(tmp_path / "missing.png", dpi=10)
