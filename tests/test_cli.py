"""CLI tests with injected OCR/face services (no model download)."""

from __future__ import annotations

import cv2
import numpy as np

from anonymizer.imaging import cli
from anonymizer.imaging.faces import FaceModelUnavailable
from anonymizer.imaging.types import BBox, FaceBox, OcrBlock, OcrResult


class FakeOcr:
    def read(self, image, transform=None):
        return OcrResult(
            text="Email: jean@example.com",
            blocks=[
                OcrBlock(
                    text="Email: jean@example.com",
                    bbox=BBox(10, 180, 300, 210),
                    confidence=0.95,
                    language="fr",
                )
            ],
            languages=["fr"],
        )


class FakeFaces:
    def detect(self, image):
        return [FaceBox(bbox=BBox(60, 40, 160, 170), confidence=0.99)]


def write_page(path) -> None:
    image = np.full((220, 320, 3), 215, dtype=np.uint8)
    for y in range(40, 170, 8):
        for x in range(60, 160, 8):
            colour = (15, 15, 15) if (x // 8 + y // 8) % 2 else (245, 245, 245)
            cv2.rectangle(image, (x, y), (x + 7, y + 7), colour, -1)
    cv2.imwrite(str(path), image)


def test_run_writes_a_pdf_and_returns_success(tmp_path):
    source = tmp_path / "page.png"
    destination = tmp_path / "out" / "result.pdf"
    write_page(source)

    code, messages = cli.run(
        source,
        destination,
        ocr=FakeOcr(),
        faces=FakeFaces(),
    )

    assert code == cli.EXIT_SUCCESS
    assert destination.exists()
    assert destination.read_bytes().startswith(b"%PDF")
    assert any("status=success" in message for message in messages)
    assert all("jean@example.com" not in message for message in messages)


def test_run_reports_missing_input_without_writing(tmp_path):
    destination = tmp_path / "result.pdf"

    code, messages = cli.run(
        tmp_path / "absent.png",
        destination,
        ocr=FakeOcr(),
        faces=FakeFaces(),
    )

    assert code == cli.EXIT_ERROR
    assert not destination.exists()
    assert any("input error" in message for message in messages)


def test_missing_yunet_model_is_explicit_and_partial(tmp_path, monkeypatch):
    def unavailable(*args, **kwargs):
        raise FaceModelUnavailable("missing")

    monkeypatch.setattr(cli, "YuNetFaceDetector", unavailable)
    source = tmp_path / "page.png"
    destination = tmp_path / "result.pdf"
    write_page(source)

    code, messages = cli.run(source, destination, ocr=FakeOcr(), faces=None)

    assert code == cli.EXIT_PARTIAL
    assert destination.exists()
    assert any("YuNet model missing" in message for message in messages)
    assert any("status=partial" in message for message in messages)


def test_parser_has_documented_choices():
    parser = cli.build_parser()
    args = parser.parse_args(["input.pdf", "-o", "out.pdf", "--blur-style", "pixelate"])
    assert args.blur_style == "pixelate"
    assert args.ner == "existing-engine"
