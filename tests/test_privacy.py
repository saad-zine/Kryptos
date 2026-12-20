"""Privacy leak regression suite for the local Python engine/service (#95).

All data here is fake and lives in tests/fixtures/sentinel. The JS suite
(web/src/lib/privacy.test.ts) covers browser-side masking, provider payloads,
exports and storage; this file covers the Python surfaces and keeps the shared
fixtures honest.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from pathlib import Path

import pymupdf
import pytest
from fastapi.testclient import TestClient
from PIL import Image
from pypdf import PdfReader

from anonymizer.service import create_app

FIXTURES = Path(__file__).parent / "fixtures" / "sentinel"
MANIFEST = json.loads((FIXTURES / "manifest.json").read_text(encoding="utf-8"))
SENTINELS: dict[str, str] = MANIFEST["sentinels"]
NOTE = (FIXTURES / "sentinel_note.txt").read_text(encoding="utf-8")

LABELS = {
    "name": "FIRSTNAME",
    "email": "EMAIL",
    "phone": "PHONE",
    "iban": "IBAN",
    "card": "CREDITCARD",
    "ice": "ICE",
    "ssn": "SSN",
    "address": "ADDRESS",
    "date": "DATEOFBIRTH",
}


def assert_no_sentinels(text: str, surface: str) -> None:
    for key, value in SENTINELS.items():
        assert value not in text, f"{surface} leaked sentinel '{key}' ({value})"


@dataclass
class Span:
    label: str
    start: int
    end: int
    text: str
    score: float = 0.99
    source: str = "ner"


class SentinelDetector:
    """Fake local model that finds every synthetic sentinel in its note."""

    name = "sentinel-fake"
    device = "cpu"

    def detect(self, text: str) -> list[Span]:
        out: list[Span] = []
        for key, label in LABELS.items():
            value = SENTINELS[key]
            cursor = 0
            while (start := text.find(value, cursor)) >= 0:
                out.append(Span(label, start, start + len(value), value))
                cursor = start + len(value)
        return out


def client() -> TestClient:
    return TestClient(create_app(detector=SentinelDetector(), device="cpu"))


def test_anonymize_masks_every_sentinel_and_reuses_prior_tokens():
    res = client().post("/anonymize", json={"text": NOTE, "threshold": 0.5})
    assert res.status_code == 200
    body = res.json()
    assert_no_sentinels(body["text"], "service /anonymize text")
    assert "[[EMAIL_1]]" in body["text"]
    assert "[[CARD_1]]" in body["text"]
    assert "[[IBAN_1]]" in body["text"]

    # The local response carries the original values only in `hits` so the
    # browser can restore/toggle them locally.
    by_value = {hit["value"]: hit["token"] for hit in body["hits"]}
    for key in [*LABELS, "money"]:
        assert SENTINELS[key] in by_value, key
    assert len(set(by_value.values())) == len(by_value), "tokens stay unique"

    prior = [{"token": "[[EMAIL_7]]", "value": SENTINELS["email"], "kind": "EMAIL"}]
    res2 = client().post("/anonymize", json={"text": NOTE, "prior": prior})
    assert res2.status_code == 200
    body2 = res2.json()
    assert_no_sentinels(body2["text"], "service /anonymize with prior")
    assert "[[EMAIL_7]]" in body2["text"]
    assert "[[EMAIL_1]]" not in body2["text"]
    token_by_value = {hit["value"]: hit["token"] for hit in body2["hits"]}
    assert token_by_value[SENTINELS["email"]] == "[[EMAIL_7]]"


@pytest.mark.parametrize("path", ["/detect", "/anonymize"])
def test_validation_errors_never_echo_document_text(path: str):
    # Threshold out of range: pydantic's default error includes the rejected
    # input, so this only passes when the service strips it.
    res = client().post(path, json={"text": NOTE, "threshold": 5})
    assert res.status_code == 422
    assert_no_sentinels(res.text, f"{path} validation error")
    assert '"input"' not in res.text

    # A malformed prior entry used to echo the rejected value too.
    res2 = client().post(
        "/anonymize",
        json={
            "text": "ok",
            "prior": [
                {"token": "[[EMAIL_1]]", "value": SENTINELS["email"], "kind": 123}
            ],
        },
    )
    assert res2.status_code == 422
    assert_no_sentinels(res2.text, "/anonymize prior validation error")


def test_document_text_is_not_logged(caplog: pytest.LogCaptureFixture):
    c = client()
    with caplog.at_level(logging.DEBUG):
        assert c.post("/anonymize", json={"text": NOTE}).status_code == 200
        assert c.post("/detect", json={"text": NOTE}).status_code == 200
    assert_no_sentinels(caplog.text, "service logs")


def test_leaky_fixture_carries_sentinels_on_every_surface():
    """Guards the shared leaky fixture: export/PDF checks must not go vacuous."""

    raw = (FIXTURES / "sentinel_leaky.pdf").read_bytes()
    for key in ("name", "email", "card", "iban"):
        assert SENTINELS[key].encode() in raw, key

    doc = pymupdf.open(FIXTURES / "sentinel_leaky.pdf")
    try:
        page = doc[0]
        text = page.get_text()
        assert SENTINELS["name"] in text
        assert SENTINELS["email"] in text  # invisible text under a black box
        metadata = doc.metadata
        assert SENTINELS["name"] in metadata["author"]
        assert SENTINELS["email"] in metadata["subject"]
        annot_text = " ".join((a.info.get("content") or "") for a in (page.annots() or []))
        assert SENTINELS["email"] in annot_text
        assert SENTINELS["phone"] in annot_text
        assert "sentinel-attachment.txt" in doc.embfile_names()
        attachment = doc.embfile_get("sentinel-attachment.txt").decode("utf-8")
        assert SENTINELS["email"] in attachment
    finally:
        doc.close()

    reader = PdfReader(FIXTURES / "sentinel_leaky.pdf")
    assert SENTINELS["email"] in str(reader.metadata.get("/Subject"))
    assert "sentinel-attachment.txt" in reader.attachments

    image = Image.open(FIXTURES / "sentinel_scan.jpg")
    exif = image.getexif()
    assert SENTINELS["name"] in str(exif.get(0x010E))
    assert SENTINELS["phone"] in str(exif.get(0x013B))
    assert SENTINELS["iban"] in str(exif.get(0x8298))
