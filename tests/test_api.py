"""FastAPI tests with injected services (no model download, no network)."""

from __future__ import annotations

import re

import cv2
import numpy as np
from fastapi.testclient import TestClient

import anonymizer.api.app as app_module
from anonymizer.imaging.output import PageOutput, render_pdf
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


def page_image(width: int = 320, height: int = 220) -> np.ndarray:
    image = np.full((height, width, 3), 215, dtype=np.uint8)
    for y in range(40, min(170, height), 8):
        for x in range(60, min(160, width), 8):
            colour = (15, 15, 15) if (x // 8 + y // 8) % 2 else (245, 245, 245)
            cv2.rectangle(image, (x, y), (x + 7, y + 7), colour, -1)
    return image


def png_bytes(image: np.ndarray | None = None) -> bytes:
    ok, buffer = cv2.imencode(".png", page_image() if image is None else image)
    assert ok
    return buffer.tobytes()


def make_client(**kwargs) -> TestClient:
    kwargs.setdefault("ocr", FakeOcr())
    kwargs.setdefault("faces", FakeFaces())
    kwargs.setdefault("allowed_origins", ["http://localhost:3000"])
    return TestClient(app_module.create_app(**kwargs))


def test_health_reports_services():
    client = make_client()
    response = client.get("/health")
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"
    assert body["faces"] == "ready"


def test_v1_models_probe_returns_an_empty_openai_list():
    client = make_client()
    response = client.get("/v1/models")
    assert response.status_code == 200
    assert response.json() == {"object": "list", "data": []}


def test_analyze_png_returns_pdf_with_metadata_headers():
    client = make_client()
    response = client.post(
        "/analyze",
        files={"file": ("page.png", png_bytes(), "image/png")},
    )

    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    assert response.content.startswith(b"%PDF")
    assert response.headers["content-disposition"] == 'attachment; filename="anonymized.pdf"'
    assert response.headers["x-anonymizer-status"] == "success"
    assert response.headers["x-anonymizer-pages"] == "1"
    assert response.headers["x-anonymizer-faces"] == "1"
    assert response.headers["x-anonymizer-entities"] == "1"
    assert response.headers["x-anonymizer-unresolved"] == "0"
    assert response.headers["x-anonymizer-text-anonymized"] == "false"
    assert "raw%20OCR%20text" in response.headers["x-anonymizer-warnings"]


def test_analyze_multipage_pdf_keeps_page_count():
    image_one = page_image()
    image_two = page_image()
    pdf = render_pdf(
        [
            PageOutput(image=image_one, text="page one", index=0),
            PageOutput(image=image_two, text="page two", index=1),
        ]
    )
    client = make_client()

    response = client.post(
        "/analyze",
        files={"file": ("scan.pdf", pdf, "application/pdf")},
    )

    assert response.status_code == 200
    assert response.headers["x-anonymizer-pages"] == "2"
    assert len(re.findall(rb"/Type\s*/Page[^s]", response.content)) == 2


def test_no_extracted_text_is_returned_in_headers():
    client = make_client()
    response = client.post(
        "/analyze",
        files={"file": ("page.png", png_bytes(), "image/png")},
    )
    assert response.status_code == 200
    values = " ".join(
        value for key, value in response.headers.items() if key.startswith("x-anonymizer")
    )
    assert "jean@example.com" not in values
    assert "Jean" not in values


def test_corrupted_image_is_rejected():
    client = make_client()
    response = client.post(
        "/analyze",
        files={"file": ("broken.png", b"not an image", "image/png")},
    )
    assert response.status_code == 400


def test_unsupported_extension_is_rejected():
    client = make_client()
    response = client.post(
        "/analyze",
        files={"file": ("notes.txt", b"hello", "text/plain")},
    )
    assert response.status_code == 415


def test_empty_upload_is_rejected():
    client = make_client()
    response = client.post(
        "/analyze",
        files={"file": ("empty.png", b"", "image/png")},
    )
    assert response.status_code == 400


def test_oversized_upload_is_rejected():
    client = make_client(max_upload_bytes=100)
    response = client.post(
        "/analyze",
        files={"file": ("big.png", b"x" * 200, "image/png")},
    )
    assert response.status_code == 413


def test_unknown_language_and_blur_style_are_rejected():
    client = make_client()
    bad_language = client.post(
        "/analyze",
        files={"file": ("page.png", png_bytes(), "image/png")},
        data={"languages": "de"},
    )
    assert bad_language.status_code == 422

    bad_style = client.post(
        "/analyze",
        files={"file": ("page.png", png_bytes(), "image/png")},
        data={"blur_style": "mosaic"},
    )
    assert bad_style.status_code == 422


def test_missing_face_model_returns_partial_pdf_with_warning(monkeypatch):
    def unavailable(*args, **kwargs):
        from anonymizer.imaging.faces import FaceModelUnavailable

        raise FaceModelUnavailable("missing")

    monkeypatch.setattr(app_module, "YuNetFaceDetector", unavailable)
    client = make_client(faces=app_module._AUTO)

    response = client.post(
        "/analyze",
        files={"file": ("page.png", png_bytes(), "image/png")},
    )

    assert response.status_code == 200
    assert response.headers["x-anonymizer-status"] == "partial"
    assert response.headers["x-anonymizer-faces"] == "0"
    assert "face%20model%20unavailable" in response.headers["x-anonymizer-warnings"]


def test_render_failure_returns_422_without_leaking_text(monkeypatch):
    from anonymizer.imaging.types import DocumentAnalysis

    monkeypatch.setattr(
        app_module,
        "analyze_document",
        lambda *args, **kwargs: DocumentAnalysis(
            pages=[],
            pdf_bytes=None,
            status="failed",
            warnings=["PDF rendering failed"],
        ),
    )
    client = make_client()

    response = client.post(
        "/analyze",
        files={"file": ("page.png", png_bytes(), "image/png")},
    )

    assert response.status_code == 422
    detail = response.json()["detail"]
    assert detail["status"] == "failed"
    assert "jean@example.com" not in str(detail)


def test_cors_exposes_anonymizer_headers():
    client = make_client()
    response = client.post(
        "/analyze",
        files={"file": ("page.png", png_bytes(), "image/png")},
        headers={"Origin": "http://localhost:3000"},
    )
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "http://localhost:3000"
    exposed = response.headers["access-control-expose-headers"].lower()
    assert "x-anonymizer-status" in exposed
    assert "content-disposition" in exposed


def test_disallowed_origin_gets_no_cors_header():
    client = make_client()
    response = client.options(
        "/analyze",
        headers={
            "Origin": "http://evil.example",
            "Access-Control-Request-Method": "POST",
        },
    )
    assert "access-control-allow-origin" not in response.headers
