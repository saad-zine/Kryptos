"""RapidOCR adapter and engine factory tests (fake engines, no model download)."""

from __future__ import annotations

import numpy as np
import pytest

from anonymizer.imaging.coordinates import Transform
from anonymizer.imaging.ocr_engine import CompositeOcrEngine, EasyOcrEngine, OcrError
from anonymizer.imaging.rapidocr_engine import (
    RapidOcrEngine,
    build_ocr_engine,
    rapidocr_available,
    resolve_latin_rec_model,
)
from anonymizer.imaging.types import BBox, OcrBlock, OcrResult


class FakeRapid:
    """Callable engine mimicking RapidOCR's ``engine(image) -> (result, elapse)``."""

    def __init__(self, results):
        self.results = results
        self.calls: list[tuple[int, ...]] = []

    def __call__(self, image):
        self.calls.append(image.shape)
        if isinstance(self.results, Exception):
            raise self.results
        return self.results, [0.01]


def engine_with(results, **kwargs) -> tuple[RapidOcrEngine, FakeRapid]:
    fake = FakeRapid(results)
    engine = RapidOcrEngine(languages=("fr", "en"), engine_factory=lambda: fake, **kwargs)
    return engine, fake


def quad(x1, y1, x2, y2):
    return [[x1, y1], [x2, y1], [x2, y2], [x1, y2]]


def test_returns_blocks_with_geometry_confidence_and_language():
    engine, fake = engine_with([(quad(10, 20, 200, 50), "Célia Naudin", 0.97)])
    result = engine.read(np.zeros((200, 300, 3), dtype=np.uint8))

    assert len(fake.calls) == 1
    assert result.status == "success"
    block = result.blocks[0]
    assert block.text == "Célia Naudin"
    assert block.bbox == BBox(10, 20, 200, 50)
    assert block.confidence == pytest.approx(0.97)
    assert block.language == "fr"
    assert result.text == "Célia Naudin"


def test_boxes_are_mapped_back_to_the_original_frame():
    transform = Transform.from_forward(np.array([[2.0, 0.0, 0.0], [0.0, 2.0, 0.0]]))
    engine, _ = engine_with([(quad(200, 300, 600, 380), "Jean Dupont", 0.9)])
    result = engine.read(np.zeros((800, 1000, 3), dtype=np.uint8), transform=transform)

    assert result.blocks[0].bbox == BBox(100, 150, 300, 190)


def test_rotated_box_records_orientation_and_tall_boxes_use_their_long_edge():
    rotated = [[100, 150], [200, 130], [210, 170], [110, 190]]
    tall = [[50, 20], [90, 20], [90, 220], [50, 220]]
    engine, _ = engine_with(
        [
            (rotated, "Incliné", 0.9),
            (tall, "Vertical", 0.9),
        ]
    )
    result = engine.read(np.zeros((300, 300, 3), dtype=np.uint8))

    by_text = {block.text: block for block in result.blocks}
    assert by_text["Incliné"].orientation == pytest.approx(11.3099, abs=0.01)
    assert by_text["Incliné"].bbox == BBox(100, 130, 210, 190)
    assert by_text["Vertical"].orientation == pytest.approx(90.0, abs=0.01)
    assert by_text["Vertical"].bbox == BBox(50, 20, 90, 220)


def test_low_confidence_and_malformed_results_are_skipped():
    engine, _ = engine_with(
        [
            (quad(0, 0, 10, 10), "certain", 0.9),
            (quad(0, 20, 10, 30), "uncertain", 0.1),
            (quad(0, 40, 10, 50), "   ", 0.9),
            (quad(0, 60, 10, 70), None, 0.9),
            (None, "no box", 0.9),
            ("bad",),
            (quad(5, 5, 5, 5), "zero", 0.9),
        ],
        min_confidence=0.3,
    )
    result = engine.read(np.zeros((100, 100, 3), dtype=np.uint8))

    assert [block.text for block in result.blocks] == ["certain"]


def test_blocks_are_sorted_in_reading_order():
    engine, _ = engine_with(
        [
            (quad(10, 60, 120, 90), "Deuxième ligne", 0.9),
            (quad(10, 10, 200, 40), "Première ligne", 0.9),
        ]
    )
    result = engine.read(np.zeros((100, 300, 3), dtype=np.uint8))

    assert [block.text for block in result.blocks] == ["Première ligne", "Deuxième ligne"]


def test_empty_result_no_result_is_success_with_no_block():
    engine, _ = engine_with(None)
    result = engine.read(np.zeros((50, 50, 3), dtype=np.uint8))

    assert result.status == "success"
    assert result.blocks == []
    assert result.text == ""


def test_engine_failure_is_wrapped_without_text():
    engine, _ = engine_with(RuntimeError("boom"))
    with pytest.raises(OcrError) as excinfo:
        engine.read(np.zeros((100, 100, 3), dtype=np.uint8))

    assert "boom" not in str(excinfo.value)


def test_empty_image_is_rejected():
    engine, _ = engine_with([])
    with pytest.raises(OcrError):
        engine.read(np.zeros((0, 0, 3), dtype=np.uint8))


def test_invalid_configuration_raises():
    with pytest.raises(ValueError):
        RapidOcrEngine(languages=[], engine_factory=lambda: None)
    with pytest.raises(ValueError):
        RapidOcrEngine(min_confidence=2.0, engine_factory=lambda: None)
    with pytest.raises(ValueError):
        RapidOcrEngine(languages=("ar",), engine_factory=lambda: None)


def test_missing_model_without_factory_is_reported(monkeypatch, tmp_path):
    monkeypatch.setenv("ANONYMIZER_RAPIDOCR_LATIN_MODEL", str(tmp_path / "missing.onnx"))
    with pytest.raises(OcrError):
        RapidOcrEngine()


def test_resolve_model_honours_env_and_default(monkeypatch, tmp_path):
    model = tmp_path / "latin.onnx"
    monkeypatch.setenv("ANONYMIZER_RAPIDOCR_LATIN_MODEL", str(model))
    assert resolve_latin_rec_model() is None

    model.write_bytes(b"onnx")
    assert resolve_latin_rec_model() == model
    assert resolve_latin_rec_model(tmp_path / "other.onnx") is None


class StaticEngine:
    def __init__(self, blocks=None, failure: Exception | None = None):
        self.blocks = blocks or []
        self.failure = failure
        self.calls = 0

    def read(self, image, transform=None):
        self.calls += 1
        if self.failure is not None:
            raise self.failure
        return OcrResult(
            text=" ".join(block.text for block in self.blocks),
            blocks=list(self.blocks),
            languages=sorted({block.language for block in self.blocks}),
        )


def latin_block(text: str, box: BBox, score: float = 0.9) -> OcrBlock:
    return OcrBlock(text=text, bbox=box, confidence=score, language="fr")


def arabic_block(text: str, box: BBox, score: float = 0.9) -> OcrBlock:
    return OcrBlock(text=text, bbox=box, confidence=score, language="ar")


def test_composite_merges_engines_and_dedupes_overlaps():
    latin = StaticEngine([latin_block("Bonjour", BBox(10, 10, 200, 40), 0.9)])
    arabic = StaticEngine(
        [
            arabic_block("مرحبا", BBox(10, 60, 200, 90), 0.95),
            arabic_block("junk", BBox(10, 10, 200, 40), 0.40),  # overlaps the Latin line
        ]
    )
    engine = CompositeOcrEngine([latin, arabic])

    result = engine.read(np.zeros((120, 300, 3), dtype=np.uint8))

    assert [block.text for block in result.blocks] == ["Bonjour", "مرحبا"]
    assert result.languages == ["ar", "fr"]
    assert latin.calls == 1 and arabic.calls == 1


def test_composite_tolerates_one_failing_engine():
    latin = StaticEngine([latin_block("Bonjour", BBox(10, 10, 200, 40))])
    arabic = StaticEngine(failure=OcrError("arabic down"))
    engine = CompositeOcrEngine([latin, arabic])

    result = engine.read(np.zeros((100, 300, 3), dtype=np.uint8))

    assert [block.text for block in result.blocks] == ["Bonjour"]


def test_composite_raises_when_every_engine_fails():
    engine = CompositeOcrEngine(
        [StaticEngine(failure=OcrError("a")), StaticEngine(failure=OcrError("b"))]
    )
    with pytest.raises(OcrError):
        engine.read(np.zeros((100, 300, 3), dtype=np.uint8))


def test_composite_requires_at_least_one_engine():
    with pytest.raises(ValueError):
        CompositeOcrEngine([])


def test_factory_prefers_rapidocr_for_latin_and_adds_easyocr_for_arabic():
    fake = FakeRapid([(quad(10, 10, 200, 40), "Bonjour", 0.9)])

    latin_only = build_ocr_engine(("fr", "en"), rapidocr_factory=lambda: fake)
    assert isinstance(latin_only, RapidOcrEngine)

    combined = build_ocr_engine(("fr", "ar"), rapidocr_factory=lambda: fake)
    assert isinstance(combined, CompositeOcrEngine)
    assert isinstance(combined.engines[0], RapidOcrEngine)
    assert isinstance(combined.engines[1], EasyOcrEngine)

    arabic_only = build_ocr_engine(("ar",), rapidocr_factory=lambda: fake)
    assert isinstance(arabic_only, EasyOcrEngine)


def test_factory_falls_back_to_easyocr_when_rapidocr_is_disabled_or_absent(monkeypatch, tmp_path):
    monkeypatch.setenv("ANONYMIZER_RAPIDOCR_LATIN_MODEL", str(tmp_path / "missing.onnx"))
    fallback = build_ocr_engine(("fr", "en"))
    assert isinstance(fallback, EasyOcrEngine)

    model = tmp_path / "latin.onnx"
    model.write_bytes(b"onnx")
    monkeypatch.setenv("ANONYMIZER_RAPIDOCR_LATIN_MODEL", str(model))
    monkeypatch.setattr(
        "anonymizer.imaging.rapidocr_engine._rapidocr_installed", lambda: False
    )
    package_missing = build_ocr_engine(("fr", "en"))
    assert isinstance(package_missing, EasyOcrEngine)

    fake = FakeRapid([])
    disabled = build_ocr_engine(
        ("fr", "en"), prefer_rapidocr=False, rapidocr_factory=lambda: fake
    )
    assert isinstance(disabled, EasyOcrEngine)


def test_factory_rejects_empty_languages():
    with pytest.raises(ValueError):
        build_ocr_engine(())


def test_rapidocr_available_requires_package_and_model(monkeypatch, tmp_path):
    monkeypatch.setattr(
        "anonymizer.imaging.rapidocr_engine._rapidocr_installed", lambda: True
    )
    model = tmp_path / "latin.onnx"
    monkeypatch.setenv("ANONYMIZER_RAPIDOCR_LATIN_MODEL", str(model))
    assert rapidocr_available() is False

    model.write_bytes(b"onnx")
    assert rapidocr_available() is True

    monkeypatch.setattr(
        "anonymizer.imaging.rapidocr_engine._rapidocr_installed", lambda: False
    )
    assert rapidocr_available() is False
