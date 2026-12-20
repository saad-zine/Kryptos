"""Turn an uploaded image or scanned PDF into page images for the pipeline.

This module only decodes input. It never writes EXIF back, never logs file
content, and returns BGR numpy arrays (the convention used by OpenCV and the
rest of the imaging package). Both file paths and in-memory uploads are
supported so the HTTP API never has to write a temporary file.
"""

from __future__ import annotations

from io import BytesIO
from pathlib import Path

import cv2
import numpy as np

DEFAULT_PDF_DPI = 200
MIN_PDF_DPI = 72
MAX_PDF_DPI = 600
IMAGE_SUFFIXES = frozenset({".png", ".jpg", ".jpeg", ".bmp", ".tif", ".tiff", ".webp"})


class DocumentReadError(RuntimeError):
    """Raised when an input file cannot be decoded; the message has no content."""


def _read_raster(source: Path | bytes) -> np.ndarray:
    from PIL import Image, ImageOps

    try:
        stream = BytesIO(source) if isinstance(source, bytes) else source
        with Image.open(stream) as image:
            image = ImageOps.exif_transpose(image)
            rgb = image.convert("RGB")
            array = np.asarray(rgb, dtype=np.uint8)
    except Exception as exc:  # noqa: BLE001 - Pillow raises several error types
        raise DocumentReadError("could not decode image") from exc
    if array.size == 0:
        raise DocumentReadError("image is empty")
    return cv2.cvtColor(array, cv2.COLOR_RGB2BGR)


def _read_pdf(source: Path | bytes, dpi: int) -> list[np.ndarray]:
    try:
        import pymupdf
    except ImportError as exc:  # pragma: no cover - dependency is declared
        raise DocumentReadError("PyMuPDF is required to read PDF files") from exc

    try:
        if isinstance(source, bytes):
            document = pymupdf.open(stream=source, filetype="pdf")
        else:
            document = pymupdf.open(str(source))
    except Exception as exc:  # noqa: BLE001 - PyMuPDF raises its own errors
        raise DocumentReadError("could not open PDF") from exc

    try:
        if document.page_count == 0:
            raise DocumentReadError("PDF has no pages")
        zoom = dpi / 72.0
        matrix = pymupdf.Matrix(zoom, zoom)
        pages: list[np.ndarray] = []
        for page in document:
            pixmap = page.get_pixmap(matrix=matrix, alpha=False)
            channels = pixmap.n
            if channels < 3:
                raise DocumentReadError("unexpected PDF page colour format")
            array = np.frombuffer(pixmap.samples, dtype=np.uint8).reshape(
                pixmap.height, pixmap.width, channels
            )
            pages.append(cv2.cvtColor(array[:, :, :3], cv2.COLOR_RGB2BGR))
        return pages
    finally:
        document.close()


def load_page_bytes(
    data: bytes,
    filename: str = "",
    *,
    dpi: int = DEFAULT_PDF_DPI,
) -> list[np.ndarray]:
    """Decode an uploaded image or PDF held in memory.

    ``filename`` is only used to read the extension; it is never logged.
    """
    if not MIN_PDF_DPI <= dpi <= MAX_PDF_DPI:
        raise ValueError(f"dpi must be between {MIN_PDF_DPI} and {MAX_PDF_DPI}")
    if not data:
        raise DocumentReadError("empty file")

    suffix = Path(filename).suffix.lower()
    if suffix == ".pdf":
        return _read_pdf(data, dpi)
    if suffix in IMAGE_SUFFIXES:
        return [_read_raster(data)]
    raise DocumentReadError(f"unsupported input type: {suffix or '(none)'}")


def load_page_images(path: str | Path, *, dpi: int = DEFAULT_PDF_DPI) -> list[np.ndarray]:
    """Load one image or every page of a PDF as BGR numpy arrays.

    Image inputs return a single-element list. PDF pages are rasterised at
    ``dpi`` in document order so that output keeps one page per source page.
    """
    if not MIN_PDF_DPI <= dpi <= MAX_PDF_DPI:
        raise ValueError(f"dpi must be between {MIN_PDF_DPI} and {MAX_PDF_DPI}")
    source = Path(path)
    if not source.is_file():
        raise DocumentReadError(f"file not found: {source.name}")
    try:
        data = source.read_bytes()
    except OSError as exc:
        raise DocumentReadError(f"could not read file: {source.name}") from exc
    return load_page_bytes(data, source.name, dpi=dpi)
