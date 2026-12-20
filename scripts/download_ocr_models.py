"""Download the PP-OCRv5 Latin recognition model used by RapidOCR.

Usage::

    uv run python scripts/download_ocr_models.py
    uv run python scripts/download_ocr_models.py --output models/my-rec.onnx

RapidOCR ships a Chinese/English recognition model that drops French accents.
The PP-OCRv5 Latin model restores them. The repository does not bundle the
file; set ``ANONYMIZER_RAPIDOCR_LATIN_MODEL`` to the downloaded file, or keep
the default location. Without the model the OCR falls back to EasyOCR.
"""

from __future__ import annotations

import argparse
import sys
import urllib.request
from pathlib import Path

DEFAULT_URL = (
    "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/"
    "v3.10.0/onnx/PP-OCRv5/rec/latin_PP-OCRv5_rec_mobile.onnx"
)
DEFAULT_OUTPUT = (
    Path(__file__).resolve().parents[1]
    / "models"
    / "latin_PP-OCRv5_rec_mobile.onnx"
)
MIN_VALID_SIZE = 1_000_000


def download(url: str, destination: Path, *, force: bool = False) -> Path:
    """Download ``url`` to ``destination``; return the written path.

    Raises:
        FileExistsError: destination exists and ``force`` is False.
        RuntimeError: the server returned something that is not the model.
    """
    if destination.exists() and not force:
        raise FileExistsError(f"{destination} already exists (use --force to replace it)")
    destination.parent.mkdir(parents=True, exist_ok=True)

    request = urllib.request.Request(url, headers={"User-Agent": "kriptos-ocr-downloader"})
    with urllib.request.urlopen(request, timeout=60) as response:  # noqa: S310 - fixed https URL
        payload = response.read()

    if len(payload) < MIN_VALID_SIZE:
        raise RuntimeError(
            f"downloaded file is too small ({len(payload)} bytes); refusing to save it"
        )
    if payload.lstrip().startswith(b"<!DOCTYPE") or payload.lstrip().startswith(b"<html"):
        raise RuntimeError("server returned an HTML page instead of the ONNX model")

    destination.write_bytes(payload)
    return destination


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default=DEFAULT_URL)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args(argv)
    try:
        path = download(args.url, args.output, force=args.force)
    except (OSError, RuntimeError) as exc:
        sys.stderr.write(f"error: {exc}\n")
        return 1
    sys.stdout.write(f"saved {path}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
