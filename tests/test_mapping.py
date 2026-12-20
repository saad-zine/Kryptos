"""Entity <-> bounding box mapping tests, including RTL and multi-block spans."""

from __future__ import annotations

from anonymizer.imaging.mapping import build_reading_text, resolve_entities, resolve_entity
from anonymizer.imaging.ner_adapter import NerEntity
from anonymizer.imaging.types import BBox, OcrBlock, ReadingText, ResolvedEntity, TextSegment


def block(text: str, x1: int, y1: int, x2: int, y2: int, language: str = "fr") -> OcrBlock:
    return OcrBlock(
        text=text,
        bbox=BBox(x1, y1, x2, y2),
        confidence=0.9,
        language=language,
    )


def test_reading_order_is_top_to_bottom_then_left_to_right():
    blocks = [
        block("monde", 120, 10, 200, 30),
        block("bonjour", 10, 10, 100, 30),
        block("seconde ligne", 10, 60, 200, 80),
    ]
    reading = build_reading_text(blocks)

    assert reading.text == "bonjour monde\nseconde ligne"
    assert not reading.rtl
    for segment in reading.segments:
        assert reading.text[segment.start : segment.end] == blocks[segment.block_index].text


def test_segments_map_every_block_exactly():
    blocks = [
        block("alpha", 10, 10, 50, 30),
        block("beta", 60, 12, 100, 32),
        block("gamma", 10, 60, 80, 80),
    ]
    reading = build_reading_text(blocks)

    for segment in reading.segments:
        expected = blocks[segment.block_index].text
        assert reading.text[segment.start : segment.end] == expected
    assert len(reading.segments) == 3


def test_arabic_line_is_read_right_to_left():
    blocks = [
        block("مرحبا", 10, 10, 90, 40, language="ar"),
        block("بكم", 120, 10, 200, 40, language="ar"),
    ]
    reading = build_reading_text(blocks)

    assert reading.rtl
    assert reading.language == "ar"
    assert reading.text == "بكم مرحبا"
    for segment in reading.segments:
        assert reading.text[segment.start : segment.end] == blocks[segment.block_index].text


def test_empty_blocks_produce_empty_reading():
    reading = build_reading_text([], default_language="en")
    assert reading.text == ""
    assert reading.segments == []
    assert reading.language == "en"


def test_entity_inside_a_single_block_resolves_to_its_box():
    blocks = [block("Email: jean@example.com", 10, 10, 300, 40)]
    reading = build_reading_text(blocks)
    start = reading.text.index("jean@example.com")
    entity = NerEntity(
        text="jean@example.com",
        label="EMAIL",
        start=start,
        end=start + len("jean@example.com"),
    )

    resolved = resolve_entity(entity, reading, blocks)

    assert resolved.resolved
    assert resolved.boxes == [blocks[0].bbox]


def test_entity_spanning_two_blocks_resolves_to_every_box():
    blocks = [
        block("Jean", 10, 10, 60, 40),
        block("Dupont", 80, 10, 180, 40),
    ]
    reading = build_reading_text(blocks)
    start = reading.text.index("Jean Dupont")
    entity = NerEntity(
        text="Jean Dupont",
        label="PERSON",
        start=start,
        end=start + len("Jean Dupont"),
    )

    resolved = resolve_entity(entity, reading, blocks)

    assert resolved.resolved
    assert resolved.boxes == [blocks[0].bbox, blocks[1].bbox]


def test_entity_on_unknown_text_is_unresolved_with_reason():
    blocks = [block("Bonjour", 10, 10, 100, 40)]
    reading = build_reading_text(blocks)
    entity = NerEntity(text="Inconnu", label="PERSON", start=0, end=7)

    resolved = resolve_entity(entity, reading, blocks)

    assert not resolved.resolved
    assert resolved.boxes == []
    assert resolved.reason


def test_entity_with_offsets_outside_the_text_is_unresolved():
    blocks = [block("Bonjour", 10, 10, 100, 40)]
    reading = build_reading_text(blocks)
    entity = NerEntity(text="Bonjour", label="PERSON", start=2, end=100)

    resolved = resolve_entity(entity, reading, blocks)

    assert not resolved.resolved
    assert resolved.boxes == []


def test_entity_characters_not_covered_by_any_block_are_unresolved():
    blocks = [block("Jean", 10, 10, 60, 40)]
    reading = ReadingText(
        text="Jean Dupont",
        segments=[TextSegment(start=0, end=4, block_index=0)],
    )
    entity = NerEntity(text="Jean Dupont", label="PERSON", start=0, end=11)

    resolved = resolve_entity(entity, reading, blocks)

    assert not resolved.resolved
    assert resolved.boxes == []
    assert "outside OCR blocks" in (resolved.reason or "")


def test_resolve_entities_keeps_unresolved_entities_in_the_list():
    blocks = [block("Bonjour", 10, 10, 100, 40)]
    reading = build_reading_text(blocks)
    entities = [
        NerEntity(text="Bonjour", label="GREETING", start=0, end=7),
        NerEntity(text="absent", label="PERSON", start=0, end=6),
    ]

    resolved = resolve_entities(entities, reading, blocks)

    assert len(resolved) == 2
    assert resolved[0].resolved
    assert not resolved[1].resolved
    assert isinstance(resolved[0], ResolvedEntity)
