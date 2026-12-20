"""Lightweight script and language detection for OCR blocks.

EasyOCR returns text and confidence but not a language. The pipeline supports
French, English and Arabic, so a block is classified from its script: Arabic
versus Latin. French and English share the Latin script, so a small heuristic
(accented characters and common words) picks French when possible and falls
back to the configured default otherwise.

The heuristic is deliberately conservative: it never rewrites text, it only
labels a block so the reading-order builder can apply RTL rules.
"""

from __future__ import annotations

import re
import unicodedata

ARABIC_RANGES: tuple[tuple[int, int], ...] = (
    (0x0600, 0x06FF),  # Arabic
    (0x0750, 0x077F),  # Arabic Supplement
    (0x08A0, 0x08FF),  # Arabic Extended-A
    (0xFB50, 0xFDFF),  # Arabic Presentation Forms-A
    (0xFE70, 0xFEFF),  # Arabic Presentation Forms-B
)

FRENCH_HINTS = frozenset("àâçéèêëîïôûùüÿœæ")
FRENCH_WORDS = frozenset(
    {
        "le",
        "la",
        "les",
        "de",
        "du",
        "des",
        "et",
        "je",
        "mon",
        "ma",
        "mes",
        "est",
        "pour",
        "avec",
        "rue",
        "avenue",
        "boulevard",
        "monsieur",
        "madame",
        "bonjour",
        "merci",
        "contrat",
        "facture",
        "adresse",
        "téléphone",
        "telephone",
    }
)

_WORD_RE = re.compile(r"[a-zà-ÿ]+")


def _is_arabic(character: str) -> bool:
    code = ord(character)
    return any(start <= code <= end for start, end in ARABIC_RANGES)


def _is_latin(character: str) -> bool:
    if _is_arabic(character):
        return False
    if not character.isalpha():
        return False
    try:
        return unicodedata.name(character, "").startswith("LATIN")
    except ValueError:  # pragma: no cover - defensive
        return False


def script_ratio(text: str) -> tuple[float, float]:
    """Return ``(arabic_ratio, latin_ratio)`` over the letters of ``text``."""
    arabic = 0
    latin = 0
    for character in text:
        if _is_arabic(character):
            arabic += 1
        elif _is_latin(character):
            latin += 1
    total = arabic + latin
    if total == 0:
        return 0.0, 0.0
    return arabic / total, latin / total


def is_rtl_text(text: str) -> bool:
    """True when the block is predominantly Arabic."""
    arabic, latin = script_ratio(text)
    return arabic > latin


def detect_language(text: str, default: str = "fr") -> str:
    """Label a block as ``"ar"``, ``"fr"`` or ``default``.

    Arabic wins on script. French is chosen when an accented character or a
    common French word is present. Otherwise the configured default is used,
    which keeps English and French from being confused silently.
    """
    if not text or not text.strip():
        return default

    arabic, latin = script_ratio(text)
    if arabic > 0.5 and arabic > latin:
        return "ar"

    lowered = text.lower()
    if any(character in FRENCH_HINTS for character in lowered):
        return "fr"
    if _WORD_RE.findall(lowered) and set(_WORD_RE.findall(lowered)) & FRENCH_WORDS:
        return "fr"
    return default


def is_rtl(language: str) -> bool:
    """True for right-to-left languages supported by the pipeline."""
    return language == "ar"
