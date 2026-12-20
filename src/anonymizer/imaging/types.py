"""Shared data contracts for the imaging pipeline.

Coordinate contract
-------------------
Every public bounding box is expressed in the ORIGINAL image reference
frame: the decoded image after EXIF orientation normalisation. Preprocessing
may resize, denoise or deskew a working copy, but :mod:`coordinates` maps the
result back to this frame before it reaches a caller.

Nothing in this module logs text: OCR output can contain personal data.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Literal

import numpy as np

Status = Literal["success", "partial", "failed", "unavailable", "error"]
"""Outcome of a pipeline step or of a whole page.

``success``      every requested step ran and was validated.
``partial``      some entities could not be located, or one branch failed.
``failed``       the page produced no usable output.
``unavailable``  an optional dependency (e.g. the YuNet model) is missing.
``error``        an expected exception was caught for that branch.
"""

ImageArray = np.ndarray


@dataclass(frozen=True, slots=True)
class BBox:
    """An axis-aligned rectangle in the original image frame.

    The rectangle is inclusive on ``x1``/``y1`` and exclusive on ``x2``/``y2``
    so that ``width == x2 - x1``. Coordinates are integers in pixels.
    """

    x1: int
    y1: int
    x2: int
    y2: int

    def __post_init__(self) -> None:
        if self.x2 < self.x1 or self.y2 < self.y1:
            raise ValueError(f"invalid bbox: {self!r}")

    @classmethod
    def from_floats(cls, x1: float, y1: float, x2: float, y2: float) -> BBox:
        """Build a bbox that fully contains the given floating-point extent."""
        return cls(
            math.floor(min(x1, x2)),
            math.floor(min(y1, y2)),
            math.ceil(max(x1, x2)),
            math.ceil(max(y1, y2)),
        )

    @property
    def width(self) -> int:
        return self.x2 - self.x1

    @property
    def height(self) -> int:
        return self.y2 - self.y1

    @property
    def area(self) -> int:
        return max(0, self.width) * max(0, self.height)

    @property
    def center(self) -> tuple[float, float]:
        return ((self.x1 + self.x2) / 2.0, (self.y1 + self.y2) / 2.0)

    def clamp(self, width: int, height: int) -> BBox:
        """Clamp the rectangle to an image of ``width`` x ``height`` pixels."""
        if width <= 0 or height <= 0:
            raise ValueError("image dimensions must be positive")
        return BBox(
            min(max(self.x1, 0), width),
            min(max(self.y1, 0), height),
            min(max(self.x2, 0), width),
            min(max(self.y2, 0), height),
        )

    def iou(self, other: BBox) -> float:
        """Intersection-over-union with ``other`` (0.0 when disjoint)."""
        ix1 = max(self.x1, other.x1)
        iy1 = max(self.y1, other.y1)
        ix2 = min(self.x2, other.x2)
        iy2 = min(self.y2, other.y2)
        inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
        if inter == 0:
            return 0.0
        union = self.area + other.area - inter
        return inter / union if union else 0.0

    def union(self, other: BBox) -> BBox:
        """Smallest rectangle containing both boxes."""
        return BBox(
            min(self.x1, other.x1),
            min(self.y1, other.y1),
            max(self.x2, other.x2),
            max(self.y2, other.y2),
        )

    def as_list(self) -> list[int]:
        return [self.x1, self.y1, self.x2, self.y2]


@dataclass(frozen=True, slots=True)
class OcrBlock:
    """One text region returned by the OCR engine.

    ``orientation`` is the counter-clockwise angle (in degrees, in the
    displayed image frame) of the text baseline relative to horizontal:
    0 for ordinary horizontal text, +15 for text rising to the right, -90
    for text running top-to-bottom. The engine computes it from the OCR quad
    after mapping the quad back to the original image frame.
    """

    text: str
    bbox: BBox
    confidence: float
    language: str
    orientation: float = 0.0


@dataclass
class OcrResult:
    """All text blocks found on one page."""

    text: str
    blocks: list[OcrBlock] = field(default_factory=list)
    languages: list[str] = field(default_factory=list)
    status: Status = "success"
    error: str | None = None


@dataclass(frozen=True, slots=True)
class FaceBox:
    """One detected face, in the original image frame."""

    bbox: BBox
    confidence: float


@dataclass
class FaceResult:
    """Face detection outcome for one page."""

    faces: list[FaceBox] = field(default_factory=list)
    status: Status = "success"
    error: str | None = None


@dataclass(frozen=True, slots=True)
class TextSegment:
    """Maps a character range of the reading text back to an OCR block."""

    start: int
    end: int
    block_index: int


@dataclass
class ReadingText:
    """Text rebuilt in reading order, with a character -> block mapping."""

    text: str = ""
    segments: list[TextSegment] = field(default_factory=list)
    language: str = "fr"
    rtl: bool = False


@dataclass
class ResolvedEntity:
    """A NER entity plus the OCR boxes it covers.

    ``resolved`` is ``False`` when at least one character of the entity is not
    covered by an OCR block. In that case ``boxes`` must not be trusted for
    masking: the caller has to report the entity as unresolved.
    """

    entity_text: str
    label: str
    start: int
    end: int
    score: float
    boxes: list[BBox] = field(default_factory=list)
    resolved: bool = False
    reason: str | None = None


@dataclass
class PageAnalysis:
    """Everything the pipeline learned about a single page."""

    index: int
    width: int
    height: int
    ocr: OcrResult
    faces: FaceResult
    reading: ReadingText
    entities: list[ResolvedEntity] = field(default_factory=list)
    final_image: ImageArray | None = None
    pdf_page: bytes | None = None
    text_anonymized: bool = False
    warnings: list[str] = field(default_factory=list)
    status: Status = "success"


@dataclass
class DocumentAnalysis:
    """Result of analysing an image or a scanned multi-page PDF."""

    pages: list[PageAnalysis] = field(default_factory=list)
    pdf_bytes: bytes | None = None
    status: Status = "success"
    warnings: list[str] = field(default_factory=list)
