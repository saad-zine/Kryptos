"""Tests for the local PII service. Uses a fake detector so no model download is needed."""

import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass

from fastapi.testclient import TestClient

import anonymizer.service as service
from anonymizer.service import create_app, mask


@dataclass
class FakeEntity:
    label: str
    start: int
    end: int
    text: str
    score: float = 0.99
    source: str = "ner"


class FakeDetector:
    name = "fake-model"

    def __init__(self, hits: list[tuple[str, str]]) -> None:
        self.hits = hits

    def detect(self, text: str) -> list[FakeEntity]:
        out = []
        for value, label in self.hits:
            cursor = 0
            while (start := text.find(value, cursor)) >= 0:
                out.append(
                    FakeEntity(label=label, start=start, end=start + len(value), text=value)
                )
                cursor = start + len(value)
        return out


def client(detector) -> TestClient:
    return TestClient(create_app(detector=detector, device="cpu"))


def test_health_reports_model():
    res = client(FakeDetector([])).get("/health")
    assert res.status_code == 200
    assert res.json()["ok"] is True
    assert res.json()["model"] == "fake-model"


def test_concurrent_health_loads_detector_once(monkeypatch):
    """Overlapping health probes while the model loads must not load it twice."""
    calls: list[object] = []
    calls_lock = threading.Lock()

    def slow_load(model_dir, threshold):
        with calls_lock:
            calls.append((model_dir, threshold))
        time.sleep(0.3)
        return FakeDetector([])

    monkeypatch.setattr(service, "_load_detector", slow_load)
    app = create_app(detector=None, device="cpu")
    start = threading.Barrier(4)
    with TestClient(app) as test_client:

        def probe():
            start.wait()
            return test_client.get("/health")

        with ThreadPoolExecutor(max_workers=4) as pool:
            responses = [future.result() for future in [pool.submit(probe) for _ in range(4)]]
    assert len(calls) == 1
    assert all(res.status_code == 200 and res.json()["model"] == "fake-model" for res in responses)


def test_detect_returns_offsets_and_kinds():
    text = "Appeler Youssef au 06 12 34 56 78"
    body = client(FakeDetector([("Youssef", "FIRSTNAME"), ("06 12 34 56 78", "PHONE")])).post(
        "/detect", json={"text": text}
    ).json()
    assert body["chars"] == len(text)
    assert [(e["label"], e["kind"]) for e in body["entities"]] == [
        ("FIRSTNAME", "PERSON"),
        ("PHONE", "PHONE"),
    ]
    for entity in body["entities"]:
        assert text[entity["start"] : entity["end"]] == entity["text"]


def test_detect_empty_text_is_cheap():
    body = client(FakeDetector([("x", "FIRSTNAME")])).post("/detect", json={"text": "  "}).json()
    assert body["entities"] == []


def test_anonymize_creates_stable_tokens():
    text = "Youssef habite à Rabat. Youssef travaille."
    body = client(FakeDetector([("Youssef", "FIRSTNAME"), ("Rabat", "CITY")])).post(
        "/anonymize", json={"text": text}
    ).json()
    assert body["text"].count("[[PERSON_1]]") == 2
    assert "[[ADDRESS_1]]" in body["text"]
    assert "Youssef" not in body["text"]
    assert {h["token"] for h in body["hits"]} == {"[[PERSON_1]]", "[[ADDRESS_1]]"}


def test_anonymize_reuses_prior_tokens():
    text = "Contact Youssef."
    prior = [{"token": "[[PERSON_4]]", "value": "Youssef", "kind": "PERSON"}]
    body = client(FakeDetector([("Youssef", "FIRSTNAME")])).post(
        "/anonymize", json={"text": text, "prior": prior}
    ).json()
    assert body["text"] == "Contact [[PERSON_4]]."
    assert body["hits"] == [{"token": "[[PERSON_4]]", "value": "Youssef", "kind": "PERSON"}]


def test_mask_skips_unmapped_labels():
    text = "Bonjour Youssef"
    entities = [FakeEntity(label="EYECOLOR", start=8, end=15, text="Youssef")]
    masked, hits = mask(text, entities, [])
    assert masked == text
    assert hits == []


def test_cors_allows_localhost_app():
    res = client(FakeDetector([])).get("/health", headers={"Origin": "http://localhost:3000"})
    assert res.headers["access-control-allow-origin"] == "http://localhost:3000"


def test_guard_drops_function_words_but_keeps_names():
    text = "Peux-tu appeler Chaima Boutaleb ?"
    body = client(FakeDetector([("Peux", "FIRSTNAME"), ("Chaima Boutaleb", "FIRSTNAME")])).post(
        "/detect", json={"text": text}
    ).json()
    assert [e["text"] for e in body["entities"]] == ["Chaima Boutaleb"]


def test_guard_ignores_other_labels():
    text = "Note interne"
    body = client(FakeDetector([("Note interne", "ORGANIZATION")])).post(
        "/detect", json={"text": text}
    ).json()
    assert [e["text"] for e in body["entities"]] == ["Note interne"]


def test_detect_adds_money_from_regex():
    text = "Total: ١٢٣٫٤٥ درهم et 99,99 €"
    body = client(FakeDetector([])).post("/detect", json={"text": text}).json()
    assert [(e["kind"], e["text"]) for e in body["entities"]] == [
        ("MONEY", "١٢٣٫٤٥ درهم"),
        ("MONEY", "99,99 €"),
    ]
    for entity in body["entities"]:
        assert text[entity["start"] : entity["end"]] == entity["text"]


def test_detect_trims_model_span_that_cuts_through_money():
    text = "Youssef 1 250,00 MAD"
    detector = FakeDetector([("Youssef 1 250", "FIRSTNAME")])
    body = client(detector).post("/detect", json={"text": text}).json()
    assert [(e["kind"], e["text"]) for e in body["entities"]] == [
        ("PERSON", "Youssef"),
        ("MONEY", "1 250,00 MAD"),
    ]
    for entity in body["entities"]:
        assert text[entity["start"] : entity["end"]] == entity["text"]


def test_anonymize_masks_trimmed_model_span_and_money():
    text = "Youssef 1 250,00 MAD"
    detector = FakeDetector([("Youssef 1 250", "FIRSTNAME")])
    body = client(detector).post("/anonymize", json={"text": text}).json()
    assert body["text"] == "[[PERSON_1]] [[MONEY_1]]"
    assert "Youssef" not in body["text"]
    assert "MAD" not in body["text"]
    assert {(h["kind"], h["value"], h["token"]) for h in body["hits"]} == {
        ("PERSON", "Youssef", "[[PERSON_1]]"),
        ("MONEY", "1 250,00 MAD", "[[MONEY_1]]"),
    }


def test_model_money_label_maps_to_money_kind():
    text = "Montant 1234"
    body = client(FakeDetector([("1234", "AMOUNT")])).post(
        "/detect", json={"text": text}
    ).json()
    assert [(e["label"], e["kind"]) for e in body["entities"]] == [
        ("AMOUNT", "MONEY")
    ]


def test_checksum_and_context_labels_map_to_canonical_kinds():
    from anonymizer.service import TOKEN_KIND

    expected = {
        "ICE": "ID",
        "CIN": "ID",
        "SIREN": "ID",
        "SIRET": "ID",
        "RIB": "BANK",
        "NIR": "SSN",
        "ADDRESS": "ADDRESS",
        "ORGANIZATION": "ORG",
    }
    for label, kind in expected.items():
        assert TOKEN_KIND[label] == kind

    text = "ICE 001234567000089 et 12 rue Hassan II"
    ice = "001234567000089"
    address = "12 rue Hassan II"
    start_address = text.index(address)
    entities = [
        FakeEntity("ICE", text.index(ice), text.index(ice) + len(ice), ice),
        FakeEntity("ADDRESS", start_address, start_address + len(address), address),
    ]
    masked, hits = mask(text, entities, [])
    assert "[[ID_1]]" in masked
    assert "[[ADDRESS_1]]" in masked
    assert ice not in masked
    assert address not in masked
    assert {(hit["kind"], hit["value"]) for hit in hits} == {
        ("ID", ice),
        ("ADDRESS", address),
    }
