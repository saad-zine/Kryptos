"""RapidOCR (PP-OCR ONNX) adapter for Latin-script pages.

RapidOCR runs the PP-OCR detection and recognition models through
onnxruntime. On small screenshots it is markedly more accurate than EasyOCR
(complete lines, French accents) and faster on CPU. The package ships with a
Chinese/English recognition model that drops accents; French text requires the
PP-OCRv5 Latin recognition model (``latin_PP-OCRv5_rec_mobile.onnx``), which
is not bundled in the repository. Set ``ANONYMIZER_RAPIDOCR_LATIN_MODEL`` or
run ``scripts/download_ocr_models.py``; when the model is absent the factory
falls back to :class:`EasyOcrEngine`.

Arabic is not handled here: :func:`build_ocr_engine` combines this engine
with :class:`EasyOcrEngine` for the Arabic script.

Like the EasyOCR adapter, this module preserves geometry, confidence and
language, maps boxes back to the original frame and never logs OCR text.
"""

from __future__ import annotations

import os
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

import numpy as np

from anonymizer.imaging.coordinates import Transform
from anonymizer.imaging.language import detect_language
from anonymizer.imaging.ocr_engine import (
    ARABIC_SCRIPT_LANGS,
    CompositeOcrEngine,
    EasyOcrEngine,
    OcrError,
    ReaderFactory,
    _reading_order,
    quad_geometry,
)
from anonymizer.imaging.types import OcrBlock, OcrResult

RAPIDOCR_MODEL_ENV = "ANONYMIZER_RAPIDOCR_LATIN_MODEL"
DEFAULT_LATIN_REC_MODEL = "latin_PP-OCRv5_rec_mobile.onnx"
PROJECT_ROOT = Path(__file__).resolve().parents[3]
DEFAULT_LANGUAGE_GROUP: tuple[str, ...] = ("fr", "en")

# ``text_score=0.0`` disables RapidOCR's own threshold: this adapter applies
# ``min_confidence`` itself, like the EasyOCR engine, so both backends share
# the same contract.
RAPIDOCR_TEXT_SCORE = 0.0

EngineFactory = Callable[[], Any]


class RapidOcrEngine:
    """Run RapidOCR and return geometry-aware blocks in the original frame."""

    def __init__(
        self,
        languages: Sequence[str] = DEFAULT_LANGUAGE_GROUP,
        *,
        min_confidence: float = 0.3,
        default_language: str | None = None,
        model_path: str | Path | None = None,
        engine_factory: EngineFactory | None = None,
    ) -> None:
        cleaned = tuple(
            dict.fromkeys(language.strip() for language in languages if language.strip())
        )
        if not cleaned:
            raise ValueError("at least one OCR language is required")
        if not 0.0 <= min_confidence <= 1.0:
            raise ValueError("min_confidence must be between 0 and 1")
        arabic = [language for language in cleaned if language in ARABIC_SCRIPT_LANGS]
        if arabic:
            raise ValueError("RapidOcrEngine handles Latin-script languages only")

        if default_language is None:
            default_language = "fr" if "fr" in cleaned else cleaned[0]

        self.languages = cleaned
        self.min_confidence = min_confidence
        self.default_language = default_language
        self.model_path = resolve_latin_rec_model(model_path)
        if engine_factory is None:
            if self.model_path is None:
                raise OcrError(
                    f"RapidOCR Latin model not found; set {RAPIDOCR_MODEL_ENV} "
                    "or run scripts/download_ocr_models.py"
                )
            resolved_model = self.model_path
            self._engine_factory: EngineFactory = lambda: _load_rapidocr(resolved_model)
        else:
            self._engine_factory = engine_factory
        self._engine: Any | None = None

    def _get_engine(self) -> Any:
        if self._engine is None:
            try:
                self._engine = self._engine_factory()
            except Exception as exc:  # noqa: BLE001 - backend errors vary
                raise OcrError("OCR engine failed to start") from exc
        return self._engine

    def read(self, image: np.ndarray, transform: Transform | None = None) -> OcrResult:
        """Recognise ``image`` and map every block to the original frame."""
        if not isinstance(image, np.ndarray) or image.size == 0:
            raise OcrError("OCR input image is empty")

        try:
            output = self._get_engine()(image)
        except OcrError:
            raise
        except Exception as exc:  # noqa: BLE001 - backend errors vary
            raise OcrError("OCR engine failed to process the image") from exc

        if isinstance(output, tuple):
            output = output[0] if output else None

        blocks: list[OcrBlock] = []
        for item in output or []:
            block = self._block_from_result(item, transform)
            if block is not None:
                blocks.append(block)
        blocks = _reading_order(blocks)
        languages = sorted({block.language for block in blocks})
        return OcrResult(
            text=" ".join(block.text for block in blocks),
            blocks=blocks,
            languages=languages,
            status="success",
        )

    def _block_from_result(
        self,
        item: Any,
        transform: Transform | None,
    ) -> OcrBlock | None:
        if not isinstance(item, (list, tuple)) or len(item) < 3:
            return None
        box, text, confidence = item[0], item[1], item[2]
        if not isinstance(text, str) or not text.strip():
            return None
        try:
            score = float(confidence)
        except (TypeError, ValueError):
            return None
        if score < self.min_confidence:
            return None

        geometry = quad_geometry(box, transform)
        if geometry is None:
            return None
        bbox, orientation = geometry
        if bbox.area == 0:
            return None

        return OcrBlock(
            text=text.strip(),
            bbox=bbox,
            confidence=max(0.0, min(1.0, score)),
            language=detect_language(text, default=self.default_language),
            orientation=orientation,
        )


def _load_rapidocr(model_path: Path) -> Any:
    from rapidocr_onnxruntime import RapidOCR  # lazy: heavy optional dependency

    return RapidOCR(rec_model_path=str(model_path), text_score=RAPIDOCR_TEXT_SCORE)


def resolve_latin_rec_model(model_path: str | Path | None = None) -> Path | None:
    """Return the Latin recognition model path, or ``None`` when absent."""
    if model_path is not None:
        candidate = Path(model_path)
    elif os.getenv(RAPIDOCR_MODEL_ENV):
        candidate = Path(os.environ[RAPIDOCR_MODEL_ENV])
    else:
        candidate = PROJECT_ROOT / "models" / DEFAULT_LATIN_REC_MODEL
    return candidate if candidate.exists() else None


def _rapidocr_installed() -> bool:
    import importlib.util

    return importlib.util.find_spec("rapidocr_onnxruntime") is not None


def rapidocr_available(model_path: str | Path | None = None) -> bool:
    """True when the RapidOCR package and the Latin model are both present."""
    return _rapidocr_installed() and resolve_latin_rec_model(model_path) is not None


def build_ocr_engine(
    languages: Sequence[str] = ("fr", "en", "ar"),
    *,
    prefer_rapidocr: bool = True,
    model_path: str | Path | None = None,
    rapidocr_factory: EngineFactory | None = None,
    reader_factory: ReaderFactory | None = None,
) -> Any:
    """Build the best available OCR engine for ``languages``.

    Latin-script languages use :class:`RapidOcrEngine` when its package and
    PP-OCRv5 Latin model are available; Arabic always uses
    :class:`EasyOcrEngine`. When both scripts are requested the two engines
    run through :class:`CompositeOcrEngine`. Without RapidOCR (or its model)
    everything falls back to the single EasyOCR engine.
    """
    cleaned = tuple(
        dict.fromkeys(language.strip() for language in languages if language.strip())
    )
    if not cleaned:
        raise ValueError("at least one OCR language is required")

    latin = tuple(language for language in cleaned if language not in ARABIC_SCRIPT_LANGS)
    arabic = tuple(language for language in cleaned if language in ARABIC_SCRIPT_LANGS)
    use_rapid = bool(latin) and prefer_rapidocr and (
        rapidocr_factory is not None or rapidocr_available(model_path)
    )

    if not use_rapid:
        return EasyOcrEngine(languages=cleaned, reader_factory=reader_factory)

    latin_engine = RapidOcrEngine(
        languages=latin,
        model_path=model_path,
        engine_factory=rapidocr_factory,
    )
    if not arabic:
        return latin_engine
    arabic_engine = EasyOcrEngine(languages=arabic, reader_factory=reader_factory)
    return CompositeOcrEngine([latin_engine, arabic_engine])
