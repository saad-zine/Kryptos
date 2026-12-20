"""Command line entry point: ``python -m anonymizer.imaging.cli``.

Reads an image or a scanned PDF, runs the anonymisation pipeline and writes a
downloadable PDF (one page per source page, faces blurred, raw OCR text in the
text layer). Only counters and statuses are printed: never extracted text.
"""

from __future__ import annotations

import argparse
import sys
from collections.abc import Sequence
from pathlib import Path

from anonymizer.imaging.documents import DEFAULT_PDF_DPI, load_page_images
from anonymizer.imaging.faces import FaceModelUnavailable, YuNetFaceDetector
from anonymizer.imaging.ner_adapter import ExistingEngineNerAdapter, NullNerAdapter
from anonymizer.imaging.pipeline import analyze_document

EXIT_SUCCESS = 0
EXIT_PARTIAL = 1
EXIT_ERROR = 2


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m anonymizer.imaging.cli",
        description=(
            "Anonymise an image or scanned PDF: blur faces and write a PDF "
            "with the raw OCR text layer."
        ),
    )
    parser.add_argument("input", type=Path, help="image or PDF file to process")
    parser.add_argument("-o", "--output", type=Path, default=Path("anonymized.pdf"))
    parser.add_argument("--languages", default="fr,en,ar")
    parser.add_argument("--dpi", type=int, default=DEFAULT_PDF_DPI)
    parser.add_argument(
        "--blur-style",
        choices=("gaussian", "pixelate", "solid"),
        default="gaussian",
    )
    parser.add_argument("--blur-strength", type=int, default=21)
    parser.add_argument(
        "--ner",
        choices=("none", "existing-engine"),
        default="existing-engine",
        help="'existing-engine' is the temporary regex/checksum adapter, not the team NER model",
    )
    return parser


def run(
    input_path: str | Path,
    output_path: str | Path,
    *,
    ocr: object | None = None,
    faces: object | None = None,
    ner: object | None = None,
    languages: Sequence[str] = ("fr", "en", "ar"),
    dpi: int = DEFAULT_PDF_DPI,
    blur_style: str = "gaussian",
    blur_strength: int = 21,
    ner_choice: str = "existing-engine",
) -> tuple[int, list[str]]:
    """Run the pipeline and write the PDF; return ``(exit_code, messages)``.

    Services can be injected for tests. Messages only contain statuses and
    counters, never OCR text or entity values.
    """
    messages: list[str] = []
    if ocr is None:
        from anonymizer.imaging.rapidocr_engine import build_ocr_engine

        ocr = build_ocr_engine(languages)
    if faces is None:
        try:
            faces = YuNetFaceDetector()
        except FaceModelUnavailable:
            faces = None
            messages.append(
                "YuNet model missing: faces will not be detected "
                "(run scripts/download_yunet.py or set ANONYMIZER_YUNET_MODEL)"
            )
    if ner is None:
        ner = ExistingEngineNerAdapter() if ner_choice == "existing-engine" else NullNerAdapter()

    try:
        images = load_page_images(input_path, dpi=dpi)
    except Exception as exc:  # noqa: BLE001 - reported as a failure, not a traceback
        return EXIT_ERROR, [*messages, f"input error: {type(exc).__name__}"]

    document = analyze_document(
        images,
        ocr=ocr,  # type: ignore[arg-type]
        faces=faces,  # type: ignore[arg-type]
        ner=ner,  # type: ignore[arg-type]
        blur_style=blur_style,
        blur_strength=blur_strength,
        output_pdf=True,
    )
    if document.pdf_bytes is None:
        messages.append("PDF could not be rendered")
        return EXIT_ERROR, messages

    destination = Path(output_path)
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_bytes(document.pdf_bytes)

    faces_count = sum(len(page.faces.faces) for page in document.pages)
    entities_count = sum(len(page.entities) for page in document.pages)
    unresolved_count = sum(
        1 for page in document.pages for entity in page.entities if not entity.resolved
    )
    messages.append(
        f"pages={len(document.pages)} faces={faces_count} "
        f"entities={entities_count} unresolved={unresolved_count} "
        f"status={document.status}"
    )
    for warning in document.warnings:
        messages.append(f"warning: {warning}")
    code = EXIT_SUCCESS if document.status == "success" else EXIT_PARTIAL
    return code, messages


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    languages = tuple(
        language.strip() for language in args.languages.split(",") if language.strip()
    )
    try:
        code, messages = run(
            args.input,
            args.output,
            languages=languages,
            dpi=args.dpi,
            blur_style=args.blur_style,
            blur_strength=args.blur_strength,
            ner_choice=args.ner,
        )
    except ValueError as exc:
        code, messages = EXIT_ERROR, [f"invalid argument: {exc}"]
    for message in messages:
        stream = sys.stdout if code == EXIT_SUCCESS else sys.stderr
        print(message, file=stream)
    return code


if __name__ == "__main__":  # pragma: no cover - exercised by the CLI runner
    raise SystemExit(main())
