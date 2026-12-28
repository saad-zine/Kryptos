"""EasyOCR adapter that preserves geometry, confidence and language.

The engine is a thin, testable wrapper around ``easyocr.Reader``:

* EasyOCR refuses to mix Arabic-script languages with Latin ones in the same
  ``Reader`` (``"Arabic is only compatible with English"``). The engine creates
  one reader per compatible group, caches each reader lazily, and merges the
  blocks afterwards (Arabic-script blocks come from the Arabic reader, Latin
  blocks from the Latin reader, overlapping duplicates keep the best score);
* ``detail=1`` quads are converted to :class:`BBox` and mapped back to the
  original frame with a :class:`Transform`;
* a block is labelled ``ar`` / ``fr`` / ``en`` from its script;
* no OCR text is ever logged.

Tests inject a fake reader, so the fast suite never downloads a model.
"""

from __future__ import annotations

import math
import os
from collections.abc import Callable, Sequence
from typing import Any, Protocol

import numpy as np

from anonymizer.imaging.coordinates import Transform
from anonymizer.imaging.language import detect_language, is_rtl, is_rtl_text
from anonymizer.imaging.types import BBox, OcrBlock, OcrResult

DEFAULT_LANGUAGES: tuple[str, ...] = ("fr", "en", "ar")
ARABIC_SCRIPT_LANGS = frozenset({"ar", "fa", "ur", "ug"})
DUPLICATE_IOU = 0.5

# EasyOCR defaults are tuned for short scene text, not dense documents: small
# body lines below ~20 px are skipped (min_size=20) and the CRAFT detector uses
# strict thresholds. These settings stay close to the defaults while keeping
# small print, and the reader still returns line-level boxes for mapping.
DEFAULT_READTEXT_OPTIONS: dict[str, Any] = {
    "detail": 1,
    "paragraph": False,
    "min_size": 10,
    "text_threshold": 0.6,
    "low_text": 0.3,
    "link_threshold": 0.35,
    "width_ths": 0.5,
    "height_ths": 0.6,
    "add_margin": 0.12,
    "canvas_size": 2560,
    "mag_ratio": 1.0,
}
# A page that yields almost no text may have missed its small body lines.
# Re-run the readers once on an upscaled copy and only keep genuinely new
# blocks. The cap keeps memory and CPU bounded on large scans.
FALLBACK_MAG_RATIO = 1.5
FALLBACK_CANVAS_SIZE = 3840
FALLBACK_MIN_EDGE = 1200
SPARSE_BLOCK_COUNT = 4
SPARSE_TEXT_CHARS = 160
BLOCK_OVERLAP = 0.3


class OcrError(RuntimeError):
    """Raised when the OCR backend fails; the message never contains text."""


class Reader(Protocol):
    """Minimal EasyOCR reader surface used by the engine."""

    def readtext(self, image: Any, detail: int = 1, **kwargs: Any) -> Sequence[Any]:
        ...


ReaderFactory = Callable[[Sequence[str], bool], Reader]


def _default_reader_factory(languages: Sequence[str], gpu: bool) -> Reader:
    import easyocr  # imported lazily: heavy dependency, not needed for unit tests

    # Kryptos Local bundles EasyOCR's weights and sets KRYPTOS_OFFLINE=1 so a
    # missing model fails fast instead of downloading at request time.
    offline = os.getenv("KRYPTOS_OFFLINE", "").strip().lower() in {"1", "true", "yes"}
    # verbose=False: EasyOCR's download progress bar writes Unicode block
    # characters that crash Windows cp1252 consoles.
    return easyocr.Reader(
        list(languages),
        gpu=gpu,
        verbose=False,
        download_enabled=not offline,
    )


def _language_groups(
    languages: tuple[str, ...],
) -> list[tuple[tuple[str, ...], str | None]]:
    """Split languages into EasyOCR-compatible readers.

    Returns ``(group_languages, filter_mode)`` pairs. ``filter_mode`` is
    ``"latin"`` / ``"arabic"`` when both scripts are requested (so each block
    is kept by the reader matching its script) or ``None`` for a single reader.
    """
    latin = tuple(language for language in languages if language not in ARABIC_SCRIPT_LANGS)
    arabic = tuple(language for language in languages if language in ARABIC_SCRIPT_LANGS)
    if arabic and latin:
        return [(latin, "latin"), (arabic, "arabic")]
    if arabic:
        # The Arabic reader transcribes Latin lines as garbage; when only
        # Arabic is requested, keep Arabic-script blocks only.
        return [(arabic, "arabic")]
    return [(latin, None)]


class EasyOcrEngine:
    """Run EasyOCR and return geometry-aware blocks."""

    def __init__(
        self,
        languages: Sequence[str] = DEFAULT_LANGUAGES,
        *,
        gpu: bool = False,
        min_confidence: float = 0.3,
        default_language: str | None = None,
        reader_factory: ReaderFactory | None = None,
        readtext_options: dict[str, Any] | None = None,
    ) -> None:
        cleaned = tuple(
            dict.fromkeys(
                language.strip() for language in languages if language.strip()
            )
        )
        if not cleaned:
            raise ValueError("at least one OCR language is required")
        if not 0.0 <= min_confidence <= 1.0:
            raise ValueError("min_confidence must be between 0 and 1")

        if default_language is None:
            if "fr" in cleaned:
                default_language = "fr"
            elif "en" in cleaned:
                default_language = "en"
            else:
                default_language = cleaned[0]

        self.languages = cleaned
        self.gpu = gpu
        self.min_confidence = min_confidence
        self.default_language = default_language
        self.readtext_options = {**DEFAULT_READTEXT_OPTIONS, **(readtext_options or {})}
        self._groups = _language_groups(cleaned)
        self._reader_factory = reader_factory or _default_reader_factory
        self._readers: dict[tuple[str, ...], Reader] = {}

    def _get_reader(self, group: tuple[str, ...]) -> Reader:
        if group not in self._readers:
            self._readers[group] = self._reader_factory(group, self.gpu)
        return self._readers[group]

    def _read_with_readers(
        self,
        image: np.ndarray,
        options: dict[str, Any],
        transform: Transform | None,
    ) -> list[OcrBlock]:
        collected: list[OcrBlock] = []
        for group, mode in self._groups:
            try:
                raw_results = self._get_reader(group).readtext(image, **options)
            except Exception as exc:  # noqa: BLE001 - backend errors vary
                raise OcrError("OCR engine failed to process the image") from exc
            for item in raw_results:
                block = self._block_from_result(item, transform)
                if block is not None and self._matches_mode(block, mode):
                    collected.append(block)
        return self._merge_groups(collected)

    @staticmethod
    def _needs_fallback(image: np.ndarray, blocks: list[OcrBlock]) -> bool:
        """Detect pages where the first pass likely saw only headings.

        Small images are skipped (preprocessing already upscales them). Large
        pages with no/minimal text are retried at a higher resolution.
        """
        height, width = image.shape[:2]
        if max(height, width) < FALLBACK_MIN_EDGE:
            return False
        if not blocks or len(blocks) <= SPARSE_BLOCK_COUNT:
            return True
        return sum(len(block.text) for block in blocks) <= SPARSE_TEXT_CHARS

    def read(self, image: np.ndarray, transform: Transform | None = None) -> OcrResult:
        """Recognise ``image`` and map every block to the original frame."""
        if not isinstance(image, np.ndarray) or image.size == 0:
            raise OcrError("OCR input image is empty")

        blocks = self._read_with_readers(image, self.readtext_options, transform)
        if self._needs_fallback(image, blocks):
            fallback_options = {
                **self.readtext_options,
                "mag_ratio": max(
                    float(self.readtext_options.get("mag_ratio", 1.0)),
                    FALLBACK_MAG_RATIO,
                ),
                "canvas_size": max(
                    int(self.readtext_options.get("canvas_size", 2560)),
                    FALLBACK_CANVAS_SIZE,
                ),
            }
            try:
                extra = self._read_with_readers(image, fallback_options, transform)
            except OcrError:
                extra = []  # the first pass is still valid
            blocks = self._add_missing_blocks(blocks, extra)
        blocks = _reading_order(blocks)

        languages = sorted({block.language for block in blocks})
        return OcrResult(
            text=" ".join(block.text for block in blocks),
            blocks=blocks,
            languages=languages,
            status="success",
        )

    @staticmethod
    def _matches_mode(block: OcrBlock, mode: str | None) -> bool:
        # Test the text's script, not the detected language: an Arabic-only
        # reader uses "ar" as its default label, so Latin garbage would be
        # labelled "ar" and survive the filter.
        if mode == "latin":
            return not is_rtl_text(block.text)
        if mode == "arabic":
            return is_rtl_text(block.text)
        return True

    @staticmethod
    def _merge_groups(blocks: list[OcrBlock]) -> list[OcrBlock]:
        """Drop overlapping duplicates produced by two readers, keeping best score."""
        return _drop_overlapping_duplicates(blocks)

    @staticmethod
    def _add_missing_blocks(
        existing: list[OcrBlock],
        extra: list[OcrBlock],
    ) -> list[OcrBlock]:
        """Keep fallback blocks that are not already covered by a first-pass box."""
        merged = list(existing)
        for block in sorted(extra, key=lambda item: (-item.confidence, item.bbox.y1)):
            if any(
                _overlap_ratio(block.bbox, other.bbox) >= BLOCK_OVERLAP
                for other in merged
            ):
                continue
            merged.append(block)
        return merged

    def _block_from_result(
        self,
        item: Any,
        transform: Transform | None,
    ) -> OcrBlock | None:
        if not isinstance(item, (list, tuple)) or len(item) < 3:
            return None
        quad, text, confidence = item[0], item[1], item[2]
        if not isinstance(text, str) or not text.strip():
            return None
        try:
            score = float(confidence)
        except (TypeError, ValueError):
            return None
        if score < self.min_confidence:
            return None

        geometry = quad_geometry(quad, transform)
        if geometry is None:
            return None
        bbox, orientation = geometry
        if bbox.area == 0:
            return None

        language = detect_language(text, default=self.default_language)
        return OcrBlock(
            text=text.strip(),
            bbox=bbox,
            confidence=max(0.0, min(1.0, score)),
            language=language,
            orientation=orientation,
        )


def _normalise_angle(angle: float) -> float:
    """Wrap an angle in degrees to the half-open interval (-180, 180]."""
    wrapped = (angle + 180.0) % 360.0 - 180.0
    if wrapped <= -180.0 + 1e-9:
        wrapped = 180.0
    return 0.0 if abs(wrapped) < 1e-9 else wrapped


def quad_geometry(
    points: Any,
    transform: Transform | None = None,
) -> tuple[BBox, float] | None:
    """Map an OCR quad to the original frame.

    Returns its enclosing :class:`BBox` and the counter-clockwise baseline
    orientation in degrees. OCR engines order a free quad clockwise from its
    top-left corner, so the top edge ``p0 -> p1`` is the baseline. Tall boxes
    (vertical text) expose a short top edge instead; their long edge is used.
    Every point is mapped with ``transform`` before measuring, so deskew and
    resize in preprocessing are undone for both the box and the angle.
    """
    if points is None:
        return None
    mapped: list[tuple[float, float]] = []
    try:
        for point in points:
            x, y = float(point[0]), float(point[1])
            if transform is not None:
                x, y = transform.apply_point(x, y)
            mapped.append((x, y))
    except (TypeError, ValueError, IndexError):
        return None
    if not mapped:
        return None

    xs = [point[0] for point in mapped]
    ys = [point[1] for point in mapped]
    bbox = BBox.from_floats(min(xs), min(ys), max(xs), max(ys))

    if len(mapped) < 2:
        return bbox, 0.0
    dx = mapped[1][0] - mapped[0][0]
    dy = mapped[1][1] - mapped[0][1]
    if len(mapped) >= 4:
        side_dx = mapped[2][0] - mapped[1][0]
        side_dy = mapped[2][1] - mapped[1][1]
        # A tall box means the text line is close to vertical; use its long
        # edge. Reading direction cannot be recovered from geometry alone, so
        # choose the counter-clockwise (+90) convention for vertical blocks.
        if math.hypot(side_dx, side_dy) > 1.15 * math.hypot(dx, dy):
            dx, dy = -side_dx, -side_dy
    if math.hypot(dx, dy) < 1e-6:
        for index in range(len(mapped)):
            next_index = (index + 1) % len(mapped)
            edge_dx = mapped[next_index][0] - mapped[index][0]
            edge_dy = mapped[next_index][1] - mapped[index][1]
            if math.hypot(edge_dx, edge_dy) > math.hypot(dx, dy):
                dx, dy = edge_dx, edge_dy
    if math.hypot(dx, dy) < 1e-6:
        return bbox, 0.0
    # Screen y points down: negate dy to get a visual counter-clockwise angle.
    return bbox, _normalise_angle(math.degrees(math.atan2(-dy, dx)))


def _drop_overlapping_duplicates(blocks: list[OcrBlock]) -> list[OcrBlock]:
    """Keep the highest-confidence block of every overlapping group."""
    ranked = sorted(
        enumerate(blocks),
        key=lambda pair: (-pair[1].confidence, pair[0]),
    )
    kept: list[tuple[int, OcrBlock]] = []
    for order, block in ranked:
        if any(block.bbox.iou(other.bbox) >= DUPLICATE_IOU for _, other in kept):
            continue
        kept.append((order, block))
    kept.sort(key=lambda pair: pair[0])
    return [block for _, block in kept]


def _overlap_ratio(first: BBox, second: BBox) -> float:
    """Intersection area divided by the smallest box area (0.0 when disjoint)."""
    ix1 = max(first.x1, second.x1)
    iy1 = max(first.y1, second.y1)
    ix2 = min(first.x2, second.x2)
    iy2 = min(first.y2, second.y2)
    inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
    if inter == 0:
        return 0.0
    smallest = min(first.area, second.area)
    return inter / smallest if smallest else 0.0


def _reading_order(blocks: list[OcrBlock]) -> list[OcrBlock]:
    """Sort blocks top-to-bottom, then left-to-right (right-to-left for Arabic)."""
    if not blocks:
        return blocks
    heights = [block.bbox.height for block in blocks if block.bbox.height > 0]
    typical = max(4.0, float(np.median(heights))) if heights else 4.0

    def key(block: OcrBlock) -> tuple[float, int]:
        row = round(block.bbox.center[1] / typical)
        x = -block.bbox.x1 if is_rtl(block.language) else block.bbox.x1
        return (row, x)

    return sorted(blocks, key=key)


class CompositeOcrEngine:
    """Run several OCR engines on the same image and merge their blocks.

    Used to combine a Latin-script engine (RapidOCR) with an Arabic-script one
    (EasyOCR): both receive the same preprocessed image and transform, so
    their boxes live in the same frame. Overlapping blocks are treated as one
    detection and the highest confidence wins. If every engine fails the
    composite raises :class:`OcrError`; a single failure is tolerated so one
    script's engine cannot discard the other's valid text.
    """

    def __init__(self, engines: Sequence[Any]) -> None:
        if not engines:
            raise ValueError("at least one OCR engine is required")
        self.engines = list(engines)

    def read(self, image: np.ndarray, transform: Transform | None = None) -> OcrResult:
        if not isinstance(image, np.ndarray) or image.size == 0:
            raise OcrError("OCR input image is empty")
        collected: list[OcrBlock] = []
        succeeded = 0
        for engine in self.engines:
            try:
                result = engine.read(image, transform=transform)
            except OcrError:
                continue
            if result.status != "success":
                continue
            succeeded += 1
            collected.extend(result.blocks)
        if succeeded == 0:
            raise OcrError("all OCR engines failed to process the image")
        blocks = _reading_order(_drop_overlapping_duplicates(collected))
        languages = sorted({block.language for block in blocks})
        return OcrResult(
            text=" ".join(block.text for block in blocks),
            blocks=blocks,
            languages=languages,
            status="success",
        )
