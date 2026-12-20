"""OCR engine tests with an injected reader (no model download)."""

from __future__ import annotations

import numpy as np
import pytest

from anonymizer.imaging.coordinates import Transform
from anonymizer.imaging.ocr_engine import EasyOcrEngine, OcrError
from anonymizer.imaging.types import BBox


class FakeReader:
    """Records calls and returns canned EasyOCR-style results."""

    def __init__(self, results):
        self.results = results
        self.calls: list[tuple[tuple[int, ...], int, dict]] = []

    def readtext(self, image, detail: int = 1, **kwargs):
        self.calls.append((image.shape, detail, dict(kwargs)))
        if isinstance(self.results, Exception):
            raise self.results
        return self.results


def engine_with(results, **kwargs) -> tuple[EasyOcrEngine, FakeReader]:
    reader = FakeReader(results)
    engine = EasyOcrEngine(reader_factory=lambda languages, gpu: reader, **kwargs)
    return engine, reader


def quad(x1, y1, x2, y2):
    return [[x1, y1], [x2, y1], [x2, y2], [x1, y2]]


def test_returns_blocks_with_geometry_and_confidence():
    engine, reader = engine_with([(quad(100, 150, 300, 190), "Mohamed Amine", 0.96)])
    result = engine.read(np.zeros((400, 500, 3), dtype=np.uint8))

    assert reader.calls[0][1] == 1
    assert len(result.blocks) == 1
    block = result.blocks[0]
    assert block.text == "Mohamed Amine"
    assert block.bbox == BBox(100, 150, 300, 190)
    assert block.confidence == pytest.approx(0.96)
    assert block.language == "fr"
    assert result.text == "Mohamed Amine"


def test_boxes_are_mapped_back_to_the_original_frame():
    # Original -> processed: upscale by 2.
    transform = Transform.from_forward(np.array([[2.0, 0.0, 0.0], [0.0, 2.0, 0.0]]))
    engine, _ = engine_with([(quad(200, 300, 600, 380), "Jean Dupont", 0.9)])
    result = engine.read(np.zeros((800, 1000, 3), dtype=np.uint8), transform=transform)

    assert result.blocks[0].bbox == BBox(100, 150, 300, 190)


def test_low_confidence_blocks_are_dropped():
    engine, _ = engine_with(
        [
            (quad(0, 0, 10, 10), "certain", 0.9),
            (quad(0, 20, 10, 30), "uncertain", 0.1),
        ],
        min_confidence=0.3,
    )
    result = engine.read(np.zeros((100, 100, 3), dtype=np.uint8))

    assert [block.text for block in result.blocks] == ["certain"]


def test_empty_and_malformed_results_are_skipped():
    engine, _ = engine_with(
        [
            (quad(0, 0, 10, 10), "   ", 0.9),
            (quad(0, 0, 10, 10), None, 0.9),
            (None, "no quad", 0.9),
            ("bad",),
            (quad(0, 20, 10, 30), "kept", 0.9),
        ]
    )
    result = engine.read(np.zeros((100, 100, 3), dtype=np.uint8))

    assert [block.text for block in result.blocks] == ["kept"]


def test_degenerate_quads_are_skipped():
    engine, _ = engine_with([(quad(5, 5, 5, 5), "zero", 0.9)])
    result = engine.read(np.zeros((100, 100, 3), dtype=np.uint8))

    assert result.blocks == []


def test_rotated_quad_records_orientation_in_the_original_frame():
    # Top edge rises to the right: dx=100, dy=-20 -> +11.31 degrees CCW.
    points = [[100, 150], [200, 130], [210, 170], [110, 190]]
    engine, _ = engine_with([(points, "Texte incliné", 0.9)])
    result = engine.read(np.zeros((300, 300, 3), dtype=np.uint8))

    block = result.blocks[0]
    assert block.bbox == BBox(100, 130, 210, 190)
    assert block.orientation == pytest.approx(11.3099, abs=0.01)


def test_orientation_follows_the_inverse_transform():
    import math

    theta = math.radians(10.0)
    # Processed (upright) baseline (1, 0) maps to original (cos, -sin).
    transform = Transform(
        np.array(
            [
                [math.cos(theta), 0.0, 0.0],
                [-math.sin(theta), 1.0, 0.0],
                [0.0, 0.0, 1.0],
            ]
        )
    )
    engine, _ = engine_with([(quad(10, 20, 110, 50), "Deskewed", 0.9)])
    result = engine.read(np.zeros((100, 200, 3), dtype=np.uint8), transform=transform)

    assert result.blocks[0].orientation == pytest.approx(10.0, abs=0.01)


def test_arabic_block_is_labelled_and_rtl_aware():
    engine, _ = engine_with([(quad(0, 0, 100, 30), "مرحبا بكم", 0.8)])
    result = engine.read(np.zeros((100, 200, 3), dtype=np.uint8))

    assert result.blocks[0].language == "ar"
    assert result.languages == ["ar"]


def test_reader_failure_is_wrapped_without_text():
    engine, _ = engine_with(RuntimeError("boom"))
    with pytest.raises(OcrError):
        engine.read(np.zeros((100, 100, 3), dtype=np.uint8))


def test_empty_image_is_rejected():
    engine, _ = engine_with([])
    with pytest.raises(OcrError):
        engine.read(np.zeros((0, 0, 3), dtype=np.uint8))


def test_invalid_configuration_raises():
    with pytest.raises(ValueError):
        EasyOcrEngine(languages=[])
    with pytest.raises(ValueError):
        EasyOcrEngine(min_confidence=2.0)


def test_arabic_and_latin_use_separate_readers():
    calls: list[tuple[str, ...]] = []
    results = {
        ("fr", "en"): [
            (quad(10, 10, 200, 40), "Jean Dupont", 0.90),
            (quad(10, 60, 200, 90), "junk", 0.60),  # misread of the Arabic line
        ],
        ("ar",): [
            (quad(10, 60, 200, 90), "مرحبا بكم", 0.95),
            (quad(10, 110, 200, 140), "hello", 0.80),  # belongs to Latin reader
        ],
    }

    class GroupReader:
        def __init__(self, group):
            self.group = group

        def readtext(self, image, detail=1, **kwargs):
            return results[self.group]

    def factory(languages, gpu):
        group = tuple(languages)
        calls.append(group)
        return GroupReader(group)

    engine = EasyOcrEngine(reader_factory=factory)
    result = engine.read(np.zeros((200, 300, 3), dtype=np.uint8))

    assert calls == [("fr", "en"), ("ar",)]
    # The overlapping misread is replaced by the higher-confidence Arabic block.
    assert [block.text for block in result.blocks] == ["Jean Dupont", "مرحبا بكم"]
    assert sorted(result.languages) == ["ar", "fr"]


def test_arabic_only_request_drops_latin_misreads():
    reader = FakeReader(
        [
            (quad(10, 10, 200, 40), "مرحبا بكم", 0.95),
            (quad(10, 60, 200, 90), "garbage latin", 0.80),
        ]
    )
    engine = EasyOcrEngine(languages=("ar",), reader_factory=lambda languages, gpu: reader)
    result = engine.read(np.zeros((200, 300, 3), dtype=np.uint8))

    assert [block.text for block in result.blocks] == ["مرحبا بكم"]


def test_tuned_detection_options_are_passed_to_the_reader():
    engine, reader = engine_with(
        [(quad(10, 10, 200, 40), "Jean Dupont", 0.9)],
        languages=("fr", "en"),
    )
    engine.read(np.zeros((100, 100, 3), dtype=np.uint8))

    _, detail, kwargs = reader.calls[0]
    assert detail == 1
    assert kwargs["min_size"] == 10
    assert kwargs["text_threshold"] == 0.6
    assert kwargs["low_text"] == 0.3
    assert kwargs["paragraph"] is False


def test_sparse_large_page_retries_upscaled_and_adds_missed_text():
    class TwoPassReader:
        def __init__(self):
            self.calls = []

        def readtext(self, image, detail=1, **kwargs):
            self.calls.append(kwargs)
            if kwargs.get("mag_ratio", 1.0) > 1.0:
                return [
                    (quad(100, 100, 700, 180), "Titre", 0.95),  # duplicate
                    (quad(100, 400, 900, 460), "Petit texte du corps", 0.80),
                ]
            return [(quad(100, 100, 700, 180), "Titre", 0.90)]

    reader = TwoPassReader()
    engine = EasyOcrEngine(
        languages=("fr", "en"),
        reader_factory=lambda languages, gpu: reader,
    )
    image = np.zeros((1600, 1200, 3), dtype=np.uint8)
    result = engine.read(image)

    assert len(reader.calls) == 2
    assert reader.calls[1]["mag_ratio"] == 1.5
    assert reader.calls[1]["canvas_size"] >= 3840
    assert [block.text for block in result.blocks] == ["Titre", "Petit texte du corps"]


def test_fallback_failure_keeps_the_first_pass():
    class FailingSecondPass:
        def __init__(self):
            self.calls = 0

        def readtext(self, image, detail=1, **kwargs):
            self.calls += 1
            if self.calls == 2:
                raise RuntimeError("out of memory")
            return [(quad(100, 100, 700, 180), "Titre", 0.9)]

    engine = EasyOcrEngine(
        languages=("fr", "en"),
        reader_factory=lambda languages, gpu: FailingSecondPass(),
    )
    result = engine.read(np.zeros((1600, 1200, 3), dtype=np.uint8))

    assert [block.text for block in result.blocks] == ["Titre"]


def test_dense_page_does_not_run_the_fallback_pass():
    lines = [
        (
            quad(40, 40 + index * 30, 500, 65 + index * 30),
            f"Ligne de texte administrative {index}",
            0.9,
        )
        for index in range(10)
    ]
    engine, reader = engine_with(lines, languages=("fr", "en"))
    engine.read(np.zeros((1600, 1200, 3), dtype=np.uint8))

    assert len(reader.calls) == 1
