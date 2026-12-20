"""Optional HTTP API for the imaging pipeline.

Run it locally with::

    uv run --extra api uvicorn anonymizer.api.app:app --host 127.0.0.1 --port 8000

The API is deliberately optional: the library works without FastAPI, and the
web app keeps working when the service is not running. Endpoints never log or
return OCR text; only the final PDF and counters/statuses are exposed.
"""

from __future__ import annotations

import os
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import quote

from fastapi import FastAPI, File, Form, HTTPException, Response, UploadFile
from fastapi.middleware.cors import CORSMiddleware

from anonymizer.imaging.documents import (
    DEFAULT_PDF_DPI,
    IMAGE_SUFFIXES,
    DocumentReadError,
    load_page_bytes,
)
from anonymizer.imaging.faces import FaceModelUnavailable, YuNetFaceDetector
from anonymizer.imaging.ner_adapter import ExistingEngineNerAdapter
from anonymizer.imaging.pipeline import OcrService, analyze_document
from anonymizer.imaging.rapidocr_engine import build_ocr_engine

SUPPORTED_LANGUAGES = frozenset({"fr", "en", "ar"})
DEFAULT_ALLOWED_ORIGINS = (
    "http://localhost:3000",
    "http://127.0.0.1:3000",
)
DEFAULT_MAX_UPLOAD_MB = 25
EXPOSED_HEADERS = [
    "Content-Disposition",
    "X-Anonymizer-Status",
    "X-Anonymizer-Pages",
    "X-Anonymizer-Faces",
    "X-Anonymizer-Entities",
    "X-Anonymizer-Unresolved",
    "X-Anonymizer-Text-Anonymized",
    "X-Anonymizer-Warnings",
]
_AUTO = object()


@dataclass
class AppState:
    """Services and caches shared by requests."""

    ocr: OcrService | None = None
    faces: object = None
    ner: object = None
    auto_faces: bool = False
    face_model_checked: bool = False
    engines: dict[tuple[str, ...], OcrService] = field(default_factory=dict)
    lock: threading.Lock = field(default_factory=threading.Lock)


def _env_allowed_origins() -> list[str]:
    raw = os.getenv("ANONYMIZER_ALLOWED_ORIGINS", "").strip()
    if not raw:
        return list(DEFAULT_ALLOWED_ORIGINS)
    return [origin.strip() for origin in raw.split(",") if origin.strip()]


def _env_max_upload_bytes() -> int:
    raw = os.getenv("ANONYMIZER_MAX_UPLOAD_MB", str(DEFAULT_MAX_UPLOAD_MB))
    try:
        megabytes = int(raw)
    except ValueError:
        megabytes = DEFAULT_MAX_UPLOAD_MB
    return max(1, megabytes) * 1024 * 1024


def _parse_languages(raw: str) -> tuple[str, ...]:
    languages = tuple(
        dict.fromkeys(part.strip().lower() for part in raw.split(",") if part.strip())
    )
    if not languages:
        raise HTTPException(status_code=422, detail="at least one language is required")
    if set(languages) - SUPPORTED_LANGUAGES:
        raise HTTPException(
            status_code=422,
            detail="supported languages are fr, en and ar",
        )
    return languages


def _resolve_faces(state: AppState) -> object:
    """Return the configured detector, or ``None`` when YuNet is unavailable.

    Missing models are retried on later requests, so downloading the model
    while the server is running starts blurring faces without a restart.
    """
    if not state.auto_faces:
        return state.faces
    if state.faces is not None:
        return state.faces
    state.face_model_checked = True
    try:
        state.faces = YuNetFaceDetector()
    except FaceModelUnavailable:
        state.faces = None
    return state.faces


def _resolve_ocr(state: AppState, languages: tuple[str, ...]) -> OcrService:
    if state.ocr is not None:
        return state.ocr
    engine = state.engines.get(languages)
    if engine is None:
        engine = build_ocr_engine(languages)
        state.engines[languages] = engine
    return engine


def create_app(
    *,
    ocr: OcrService | None = None,
    faces: object = _AUTO,
    ner: object = None,
    allowed_origins: list[str] | None = None,
    max_upload_bytes: int | None = None,
) -> FastAPI:
    """Build the FastAPI application.

    ``ocr`` / ``faces`` / ``ner`` can be injected for tests. By default the
    face detector is created lazily from the YuNet model; when the model is
    missing the PDF is still produced and the status is ``partial``.
    """
    app = FastAPI(
        title="Kriptos anonymizer API",
        version="0.1.0",
        description=(
            "Blur faces and return a PDF for an image or scanned PDF. "
            "The PDF text layer is the raw OCR text, not anonymised."
        ),
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(allowed_origins or _env_allowed_origins()),
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["*"],
        expose_headers=EXPOSED_HEADERS,
    )

    state = AppState(
        ocr=ocr,
        faces=None if faces is _AUTO else faces,
        ner=ner if ner is not None else ExistingEngineNerAdapter(),
        auto_faces=faces is _AUTO,
    )
    app.state.services = state
    limit = max_upload_bytes if max_upload_bytes is not None else _env_max_upload_bytes()

    @app.get("/")
    def root() -> dict[str, str]:
        return {"service": "kriptos-anonymizer", "docs": "/docs", "health": "/health"}

    @app.get("/health")
    def health() -> dict[str, str]:
        if state.faces is not None:
            faces_status = "ready"
        elif state.auto_faces and not state.face_model_checked:
            faces_status = "lazy"
        else:
            faces_status = "unavailable"
        return {
            "status": "ok",
            "ocr": "ready" if state.ocr is not None or state.engines else "lazy",
            "faces": faces_status,
        }

    @app.get("/v1/models")
    def models() -> dict[str, object]:
        """Minimal OpenAI-style model list.

        Some local tools probe ``GET /health`` then ``GET /v1/models`` on port
        8000 to detect an OpenAI-compatible server. This service only exposes
        the anonymisation endpoints, so the list is intentionally empty rather
        than a 404.
        """
        return {"object": "list", "data": []}

    @app.post(
        "/analyze",
        response_class=Response,
        responses={
            200: {"content": {"application/pdf": {}}},
            400: {"description": "The uploaded file could not be decoded"},
            413: {"description": "The uploaded file is too large"},
            415: {"description": "Unsupported file type"},
            422: {"description": "Invalid options or no PDF could be produced"},
        },
    )
    def analyze(
        file: Annotated[UploadFile, File(description="Image or scanned PDF")],
        blur_style: Annotated[
            Literal["gaussian", "pixelate", "solid"], Form()
        ] = "gaussian",
        dpi: Annotated[int, Form(ge=72, le=600)] = DEFAULT_PDF_DPI,
        languages: Annotated[str, Form()] = "fr,en,ar",
    ) -> Response:
        payload = file.file.read(limit + 1)
        if len(payload) > limit:
            raise HTTPException(
                status_code=413,
                detail=f"file is larger than {limit // (1024 * 1024)} MB",
            )
        if not payload:
            raise HTTPException(status_code=400, detail="empty upload")

        suffix = Path(file.filename or "").suffix.lower()
        if suffix != ".pdf" and suffix not in IMAGE_SUFFIXES:
            raise HTTPException(
                status_code=415,
                detail="upload an image (png, jpg, tiff, webp, bmp) or a PDF",
            )
        parsed_languages = _parse_languages(languages)

        try:
            pages = load_page_bytes(payload, file.filename or "", dpi=dpi)
        except (DocumentReadError, ValueError) as exc:
            raise HTTPException(
                status_code=400,
                detail="the uploaded file could not be decoded",
            ) from exc

        with state.lock:
            engine = _resolve_ocr(state, parsed_languages)
            detector = _resolve_faces(state)
            try:
                document = analyze_document(
                    pages,
                    ocr=engine,
                    faces=detector,  # type: ignore[arg-type]
                    ner=state.ner,  # type: ignore[arg-type]
                    blur_style=blur_style,
                    output_pdf=True,
                )
            except Exception as exc:  # noqa: BLE001 - never leak internal details
                raise HTTPException(status_code=500, detail="analysis failed") from exc

        if document.pdf_bytes is None:
            raise HTTPException(
                status_code=422,
                detail={
                    "message": "no PDF could be produced",
                    "status": document.status,
                    "warnings": document.warnings,
                },
            )

        faces_count = sum(len(page.faces.faces) for page in document.pages)
        entities_count = sum(len(page.entities) for page in document.pages)
        unresolved_count = sum(
            1 for page in document.pages for entity in page.entities if not entity.resolved
        )
        headers = {
            "Content-Disposition": 'attachment; filename="anonymized.pdf"',
            "Cache-Control": "no-store",
            "X-Anonymizer-Status": document.status,
            "X-Anonymizer-Pages": str(len(document.pages)),
            "X-Anonymizer-Faces": str(faces_count),
            "X-Anonymizer-Entities": str(entities_count),
            "X-Anonymizer-Unresolved": str(unresolved_count),
            "X-Anonymizer-Text-Anonymized": "false",
            "X-Anonymizer-Warnings": quote("; ".join(document.warnings), safe=""),
        }
        return Response(
            content=document.pdf_bytes,
            media_type="application/pdf",
            headers=headers,
        )

    return app


app = create_app()
