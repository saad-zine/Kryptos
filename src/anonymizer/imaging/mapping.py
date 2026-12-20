"""Map NER character offsets back to OCR bounding boxes.

OCR blocks are regrouped into lines, lines are ordered top-to-bottom, and
blocks inside a line are ordered left-to-right or right-to-left depending on
the script. The rebuilt text keeps a ``char_start/char_end -> block`` map, so
an entity that spans several blocks is resolved to every box it covers.

An entity that cannot be located exactly is returned with ``resolved=False``
and a reason. The module never guesses a box silently.
"""

from __future__ import annotations

from collections import Counter

from anonymizer.imaging.language import is_rtl
from anonymizer.imaging.ner_adapter import NerEntity
from anonymizer.imaging.types import (
    BBox,
    OcrBlock,
    ReadingText,
    ResolvedEntity,
    TextSegment,
)

DEFAULT_LANGUAGE = "fr"


def _dominant_language(blocks: list[OcrBlock], default: str) -> str:
    if not blocks:
        return default
    counts = Counter(block.language for block in blocks)
    return counts.most_common(1)[0][0]


def _same_line(first: OcrBlock, second: OcrBlock) -> bool:
    overlap = min(first.bbox.y2, second.bbox.y2) - max(first.bbox.y1, second.bbox.y1)
    smallest = min(first.bbox.height, second.bbox.height)
    if smallest <= 0:
        return False
    if overlap >= 0.5 * smallest:
        return True
    return abs(first.bbox.center[1] - second.bbox.center[1]) <= 0.6 * smallest


def _group_lines(blocks: list[OcrBlock]) -> list[list[tuple[int, OcrBlock]]]:
    indexed = list(enumerate(blocks))
    indexed.sort(key=lambda pair: pair[1].bbox.center[1])

    lines: list[list[tuple[int, OcrBlock]]] = []
    for pair in indexed:
        placed = False
        for line in lines:
            if any(_same_line(pair[1], other) for _, other in line):
                line.append(pair)
                placed = True
                break
        if not placed:
            lines.append([pair])

    lines.sort(key=lambda line: min(block.bbox.y1 for _, block in line))
    return lines


def build_reading_text(
    blocks: list[OcrBlock],
    *,
    default_language: str = DEFAULT_LANGUAGE,
) -> ReadingText:
    """Rebuild the page text in reading order with a character -> block map."""
    if not blocks:
        return ReadingText(
            text="",
            segments=[],
            language=default_language,
            rtl=is_rtl(default_language),
        )

    language = _dominant_language(blocks, default_language)
    lines = _group_lines(blocks)

    parts: list[str] = []
    segments: list[TextSegment] = []
    cursor = 0
    for line_index, line in enumerate(lines):
        line_language = _dominant_language([block for _, block in line], default_language)
        reverse = is_rtl(line_language)
        line.sort(key=lambda pair: pair[1].bbox.x1, reverse=reverse)

        if line_index:
            parts.append("\n")
            cursor += 1
        for position, (block_index, block) in enumerate(line):
            if position:
                parts.append(" ")
                cursor += 1
            start = cursor
            parts.append(block.text)
            cursor += len(block.text)
            segments.append(
                TextSegment(start=start, end=cursor, block_index=block_index)
            )

    return ReadingText(
        text="".join(parts),
        segments=segments,
        language=language,
        rtl=is_rtl(language),
    )


def resolve_entity(
    entity: NerEntity,
    reading: ReadingText,
    blocks: list[OcrBlock],
) -> ResolvedEntity:
    """Attach every OCR box covered by ``entity`` or explain why it cannot be."""
    text = reading.text
    start = entity.start
    end = entity.end

    resolved = ResolvedEntity(
        entity_text=entity.text,
        label=entity.label,
        start=start,
        end=end,
        score=entity.score,
    )

    if start < 0 or end > len(text) or start >= end:
        resolved.reason = "entity offsets are outside the reading text"
        return resolved

    if text[start:end].strip() != entity.text.strip():
        resolved.reason = "entity text does not match the reading text at those offsets"
        return resolved

    hits = [segment for segment in reading.segments if segment.start < end and segment.end > start]
    if not hits:
        resolved.reason = "entity does not overlap any OCR block"
        return resolved

    covered = [False] * (end - start)
    for segment in hits:
        low = max(start, segment.start)
        high = min(end, segment.end)
        for offset in range(low, high):
            covered[offset - start] = True

    for offset, is_covered in enumerate(covered):
        if not is_covered and not text[start + offset].isspace():
            resolved.reason = "entity contains characters outside OCR blocks"
            return resolved

    boxes: list[BBox] = []
    seen: set[int] = set()
    for segment in hits:
        if segment.block_index in seen:
            continue
        seen.add(segment.block_index)
        boxes.append(blocks[segment.block_index].bbox)

    resolved.boxes = boxes
    resolved.resolved = True
    return resolved


def resolve_entities(
    entities: list[NerEntity],
    reading: ReadingText,
    blocks: list[OcrBlock],
) -> list[ResolvedEntity]:
    """Resolve every entity, preserving order and never dropping an unresolved one."""
    return [resolve_entity(entity, reading, blocks) for entity in entities]
