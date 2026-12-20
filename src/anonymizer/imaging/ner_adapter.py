"""Contract between OCR and the project's future NER model.

The pipeline only depends on the :class:`NerService` protocol. The project's
own model is not implemented here and must not be replaced: when it is ready,
wrap it in a class that implements ``detect(request) -> list[NerEntity]`` and
pass it to :func:`anonymizer.imaging.pipeline.analyze_page`.

:class:`ExistingEngineNerAdapter` is a TEMPORARY adapter around the regex and
checksum detectors that already ship with the project. It exists so the
pipeline can be exercised end to end before the model lands, and it is clearly
marked as such.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Protocol

from anonymizer.engine import DetectionEngine
from anonymizer.imaging.types import OcrBlock, ReadingText, TextSegment


@dataclass(frozen=True, slots=True)
class NerEntity:
    """An entity returned by a NER service, as character offsets in the text."""

    text: str
    label: str
    start: int
    end: int
    score: float = 1.0


@dataclass(frozen=True, slots=True)
class NerRequest:
    """Everything a NER service needs to locate entities in an OCR page."""

    text: str
    blocks: list[OcrBlock]
    segments: list[TextSegment] = field(default_factory=list)
    language: str = "fr"


class NerService(Protocol):
    """The interface the project's NER model must implement."""

    def detect(self, request: NerRequest) -> list[NerEntity]:
        ...


def build_request(reading: ReadingText, blocks: list[OcrBlock]) -> NerRequest:
    """Assemble the request sent to a NER service."""
    return NerRequest(
        text=reading.text,
        blocks=list(blocks),
        segments=list(reading.segments),
        language=reading.language,
    )


class NullNerAdapter:
    """TEMPORARY no-op adapter: returns no entity.

    Use it when the NER model is not connected yet. It keeps the pipeline
    functional without pretending that detection happened.
    """

    def detect(self, request: NerRequest) -> list[NerEntity]:
        return []


class ExistingEngineNerAdapter:
    """TEMPORARY adapter around the current regex/checksum detection engine.

    This is NOT the project's NER model. It is a labelled fallback used to test
    the OCR -> entity -> bbox mapping end to end. Replace it with a
    :class:`NerService` implementation when the model is ready.
    """

    def __init__(self, engine: DetectionEngine | None = None) -> None:
        self._engine = engine or DetectionEngine()

    def detect(self, request: NerRequest) -> list[NerEntity]:
        if not request.text.strip():
            return []
        return [
            NerEntity(
                text=entity.text,
                label=entity.label,
                start=entity.start,
                end=entity.end,
                score=entity.score,
            )
            for entity in self._engine.detect_all(request.text)
        ]
