"""Tests for monetary amount detection, masking and model label mapping."""

from __future__ import annotations

import pytest

from anonymizer.anonymize import anonymize_text
from anonymizer.detect import Entity, validate_entity_offsets
from anonymizer.detectors.regex_detector import detect_all_regex, money_detector
from anonymizer.fakes import FakeGenerator

MONEY_POSITIVE = [
    "1 250,00 MAD",
    "29758 MAD",
    "8 500,00 DH",
    "2500 DHS",
    "2500 dh",
    "MAD 1 250,00",
    "$1,250.50",
    "99,99 €",
    "€ 12,50",
    "£40",
    "US$1,250.50",
    "CA$99.99",
    "1.250,50 EUR",
    "1,234,567.89 USD",
    "INR 1,25,000",
    "12 500,00MAD",
    "2 500 درهم",
    "١٢٥٠ درهم",
    "١٢٣٫٤٥ درهم",
    "١٬٢٥٠ درهم",
    "1 250,00 د.م.",
    "4500 dirhams",
    "12 500,00 euros",
    "1 000 US dollars",
]

MONEY_NEGATIVE = [
    "2026-04-30",
    "+212 6 12 34 56 78",
    "4242 4242 4242 4242",
    "BP 1234",
    "99.5%",
    "2500 meters",
    "2500 MADRID",
    "nomad 2500",
    "1 250,00",
    "10 %",
    "1.2.3 EUR",
]


@pytest.mark.parametrize("text", MONEY_POSITIVE)
def test_money_detector_matches_full_amount(text):
    entities = money_detector.detect(text)
    assert [(text[e.start : e.end], e.label) for e in entities] == [(text, "MONEY")]
    validate_entity_offsets(text, entities)


@pytest.mark.parametrize("text", MONEY_NEGATIVE)
def test_money_detector_ignores_non_money(text):
    assert money_detector.detect(text) == []


def test_money_detector_inside_sentence():
    text = "Le total s'élève à 1 250,00 MAD hors taxes et 99,99 € de frais."
    found = [text[e.start : e.end] for e in money_detector.detect(text)]
    assert found == ["1 250,00 MAD", "99,99 €"]


def test_detect_all_regex_includes_money():
    text = "Facture 2026-04-30: 2 500 درهم à payer."
    labels = {e.label for e in detect_all_regex(text)}
    assert "MONEY" in labels


def test_money_fake_strategy_returns_currency():
    text = "Total 1 250,00 MAD"
    amount = "1 250,00 MAD"
    start = text.index(amount)
    entities = [
        Entity("MONEY", start, start + len(amount), amount, 1.0, "regex")
    ]
    redacted = anonymize_text(
        text, entities, strategy="fake", faker=FakeGenerator(seed=5)
    )
    assert amount not in redacted
    assert redacted.startswith("Total ")


def test_model_money_labels_map_to_money_and_are_not_skipped():
    from anonymizer.detectors.ner import DEFAULT_SKIP_LABELS, canonical_label

    for label in (
        "AMOUNT",
        "CURRENCY",
        "CURRENCYCODE",
        "CURRENCYNAME",
        "CURRENCYSYMBOL",
    ):
        assert canonical_label(label) == "MONEY"
        assert label not in DEFAULT_SKIP_LABELS
        assert "MONEY" not in DEFAULT_SKIP_LABELS
