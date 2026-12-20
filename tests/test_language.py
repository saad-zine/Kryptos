"""Script and language detection tests."""

from __future__ import annotations

import pytest

from anonymizer.imaging.language import detect_language, is_rtl, is_rtl_text, script_ratio


def test_arabic_is_detected():
    assert detect_language("مرحبا بكم في المغرب") == "ar"
    assert is_rtl("ar")
    assert is_rtl_text("مرحبا")


def test_french_is_detected_from_accents():
    assert detect_language("Adresse électronique") == "fr"


def test_french_is_detected_from_common_words():
    assert detect_language("Le contrat de la rue") == "fr"


def test_english_falls_back_to_default():
    assert detect_language("Hello John", default="en") == "en"


def test_ambiguous_latin_uses_default():
    assert detect_language("ABC 123", default="fr") == "fr"
    assert detect_language("ABC 123", default="en") == "en"


def test_empty_text_returns_default():
    assert detect_language("", default="fr") == "fr"
    assert detect_language("   ", default="en") == "en"


def test_script_ratio_on_mixed_text():
    arabic, latin = script_ratio("مرحبا hello")
    assert arabic > 0
    assert latin > 0
    assert arabic + latin == pytest.approx(1.0)


def test_script_ratio_without_letters():
    assert script_ratio("1234 - !!!") == (0.0, 0.0)


def test_is_rtl_is_false_for_latin_languages():
    assert not is_rtl("fr")
    assert not is_rtl("en")
