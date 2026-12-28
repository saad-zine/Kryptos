"""Local HTTP service that exposes the fine-tuned Moroccan PII model for Kryptos.

Run:  python -m anonymizer.service            # http://127.0.0.1:8123
Env:  KRYPTOS_MODEL_DIR  fine-tuned model folder (default: training/model_v2)
      KRYPTOS_PORT       port (default 8123)
      KRYPTOS_ORIGINS    comma-separated allowed browser origins
      DEVICE             torch device (default: cuda if available, else cpu)
      ANONYMIZER_DTYPE   model weights dtype (default: bfloat16 on cpu/cuda)
      (legacy NEMO_* names are still accepted)

Endpoints
  GET  /health     service + model status
  POST /detect     {"text": "...", "threshold": 0.5} -> entities with offsets and scores
  POST /anonymize  {"text": "...", "prior": [...]}   -> masked text + token map

The service returns character offsets into the original text, so the browser can
highlight, mask and restore without re-tokenising.
"""

from __future__ import annotations

import argparse
import os
import threading
import time
from dataclasses import replace
from pathlib import Path
from typing import Protocol

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from anonymizer.detectors.regex_detector import money_detector

PROJECT_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_MODEL_DIR = PROJECT_ROOT / "training" / "model_v2"
DEFAULT_PORT = 8123
DEFAULT_ORIGINS = ["http://localhost:3000", "http://127.0.0.1:3000"]


def _env(suffix: str, default: str = "") -> str:
    """Read KRYPTOS_* first, falling back to the pre-rename NEMO_* name."""
    return os.getenv(f"KRYPTOS_{suffix}", os.getenv(f"NEMO_{suffix}", default))

# NER label -> token kind used by the web app (web/src/lib/anonymize.ts EntityKind).
TOKEN_KIND = {
    "FIRSTNAME": "PERSON",
    "LASTNAME": "PERSON",
    "MIDDLENAME": "PERSON",
    "PREFIX": "PERSON",
    "CITY": "ADDRESS",
    "STREET": "ADDRESS",
    "BUILDINGNUMBER": "ADDRESS",
    "ZIPCODE": "ADDRESS",
    "ZIP": "ADDRESS",
    "COUNTY": "ADDRESS",
    "STATE": "ADDRESS",
    "SECONDARYADDRESS": "ADDRESS",
    "ORGANIZATION": "ORG",
    "CREDITCARDISSUER": "ORG",
    "EMAIL": "EMAIL",
    "PHONE": "PHONE",
    "IBAN": "IBAN",
    "BANKACCOUNT": "BANK",
    "RIB": "BANK",
    "SSN": "ID",
    "NIR": "SSN",
    "ICE": "ID",
    "CIN": "ID",
    "SIREN": "ID",
    "SIRET": "ID",
    "ADDRESS": "ADDRESS",
    "MASKEDNUMBER": "ID",
    "AMOUNT": "MONEY",
    "CURRENCY": "MONEY",
    "CURRENCYCODE": "MONEY",
    "CURRENCYNAME": "MONEY",
    "CURRENCYSYMBOL": "MONEY",
    "CARD": "CARD",
    "CREDITCARD": "CARD",
    "IPADDRESS": "IP",
    "DATEOFBIRTH": "DATE",
    "DATE": "DATE",
    "MONEY": "MONEY",
}


class EntityLike(Protocol):
    label: str
    start: int
    end: int
    text: str
    score: float
    source: str


# Labels whose value is a name. The guard below only ever drops single-token
# spans with these labels, so a multi-word organisation called "Note interne"
# is still masked.
PERSON_LABELS = ("FIRSTNAME", "LASTNAME", "MIDDLENAME", "PERSON")
LOCATION_LABELS = ("CITY", "STREET", "ADDRESS", "COUNTY", "STATE", "SECONDARYADDRESS")
GUARDED_LABELS = frozenset(PERSON_LABELS + LOCATION_LABELS)

# Common sentence-initial verbs and capitalised common nouns in the languages
# the model was trained on. The output head sometimes tags one of these as a
# person or place ("Peux", "Card", "Salaire", "MAD hors"); dropping spans made
# only of this closed list removes the noise without touching real names.
STOPWORDS = [
    # Common French verbs and fillers
    "peux", "peut", "pouvez", "pouvons", "veux", "veut", "voulez", "dois", "doit",
    "devez", "fais", "fait", "faites", "suis", "es", "est", "sommes", "etes",
    "sont", "ai", "as", "avons", "avez", "ont", "etait", "ete", "sera", "seront",
    "avoir", "etre", "aller", "va", "vas", "allons", "allez", "vais", "puis",
    "preparer", "prepare", "preparez", "appeler", "appele", "appelez", "envoyer",
    "envoie", "envoyez", "confirmer", "confirme", "confirmez", "merci", "bonjour",
    "bonsoir", "salut", "oui", "non", "note", "interne", "dossier", "resume",
    "rendez", "clinique", "aujourd", "demain", "hier", "ici", "maintenant", "apres",
    "avant", "aussi", "besoin",
    # Finance / invoice words the model can confuse with names or places
    "salaire", "paie", "paye", "acompte", "facture", "factures", "total", "montant",
    "somme", "virement", "paiement", "paiements", "taxe", "taxes", "hors", "remise",
    "solde", "echeance", "devis", "recu", "recus", "depense", "depenses", "budget",
    "prix", "cout", "frais", "mad", "dh", "dhs", "eur", "usd", "dirham", "درهم",
    "ريال", "دينار", "دولار", "يورو",
    # English words seen in bilingual documents
    "the", "and", "for", "with", "from", "this", "that", "have", "will", "your",
    "our", "their", "they", "card", "internal", "appointment", "doctor", "patient",
    "record", "form", "summary", "next", "steps", "contact", "phone", "email",
    "review", "intake", "deposit", "file", "signed", "consent", "salary", "invoice",
    "amount", "payment", "tax", "net", "gross",
]


class Detector(Protocol):
    name: str

    def detect(self, text: str) -> list: ...


def _normalise(value: str) -> str:
    """Lowercase and strip accents so "Résumé" and "resume" compare equal."""
    import unicodedata

    return "".join(
        c for c in unicodedata.normalize("NFD", value.lower()) if unicodedata.category(c) != "Mn"
    )


def guard(text: str, entities: list) -> list:
    """Drop name/place spans that are only function or finance-context words."""
    stop = {_normalise(word) for word in STOPWORDS}
    kept = []
    for entity in entities:
        value = text[entity.start : entity.end]
        words = [_normalise(part).strip(".,;:!?()'\"«»") for part in value.split()]
        if entity.label in GUARDED_LABELS and words and all(word in stop for word in words):
            continue
        kept.append(entity)
    return kept


def _trim_around_money(text: str, entities: list, money: list) -> list:
    """Trim model spans around money spans without dropping outside text.

    A model entity can partially cover an amount (for example a span that
    chains a name and half of an invoice total). Dropping it would leak the
    name; letting either span win untrimmed would leak part of the amount.
    Subtract the money ranges and keep the trimmed model pieces instead.
    """
    kept = []
    for entity in entities:
        ranges = [(entity.start, entity.end)]
        for block in money:
            if block.end <= entity.start or block.start >= entity.end:
                continue
            remaining = []
            for start, end in ranges:
                if block.end <= start or block.start >= end:
                    remaining.append((start, end))
                    continue
                if start < block.start:
                    remaining.append((start, block.start))
                if block.end < end:
                    remaining.append((block.end, end))
            ranges = remaining
        for start, end in ranges:
            while start < end and text[start].isspace():
                start += 1
            while end > start and text[end - 1].isspace():
                end -= 1
            if start >= end:
                continue
            if (start, end) == (entity.start, entity.end):
                kept.append(entity)
            else:
                kept.append(replace(entity, start=start, end=end, text=text[start:end]))
    return kept


def _combine_entities(text: str, detector: Detector) -> list:
    """Model entities plus deterministic monetary amounts.

    The fine-tuned model is not trained on AMOUNT/CURRENCY labels, so money is
    always complemented with the local regex detector. Model spans that cross a
    money span are trimmed so neither amount nor adjacent names leak.
    """
    if not text.strip():
        return []
    entities = detector.detect(text)
    money = money_detector.detect(text)
    if not money:
        return entities
    kept = _trim_around_money(text, entities, money)
    return sorted([*kept, *money], key=lambda e: e.start)


def _load_detector(model_dir: Path, threshold: float):
    """Build a real NerDetector pointed at the fine-tuned checkpoint."""
    from anonymizer.detectors.ner import MODEL_NAME, NerDetector

    source = str(model_dir) if model_dir.exists() else MODEL_NAME
    detector = NerDetector(
        confidence_threshold=threshold,
        cache_dir=str(PROJECT_ROOT / ".hf-cache"),
        device=_env("DEVICE") or None,
        model_name=source,
    )
    detector.name = f"kryptos-moroccan:{model_dir.name}" if model_dir.exists() else MODEL_NAME
    return detector


class DetectRequest(BaseModel):
    text: str = Field(default="", max_length=400_000)
    threshold: float = Field(default=0.5, ge=0.0, le=1.0)


class EntityOut(BaseModel):
    label: str
    kind: str
    start: int
    end: int
    text: str
    score: float
    source: str


class DetectResponse(BaseModel):
    model: str
    device: str
    chars: int
    entities: list[EntityOut]
    ms: float


class PriorHit(BaseModel):
    token: str
    value: str
    kind: str


class AnonymizeRequest(BaseModel):
    text: str = Field(default="", max_length=400_000)
    prior: list[PriorHit] = Field(default_factory=list)
    threshold: float = Field(default=0.5, ge=0.0, le=1.0)


class HitOut(BaseModel):
    token: str
    value: str
    kind: str


class AnonymizeResponse(BaseModel):
    model: str
    text: str
    hits: list[HitOut]
    entities: int
    ms: float


def mask(text: str, entities: list, prior: list[dict]) -> tuple[str, list[dict]]:
    """Replace entity spans with stable [[KIND_n]] tokens, reusing prior tokens."""
    spans = sorted(
        (e for e in entities if e.start < e.end and text[e.start : e.end].strip()),
        key=lambda e: (e.start, -(e.end - e.start)),
    )
    by_value = {f"{h['kind']}:{h['value']}": dict(h) for h in prior}
    counts: dict[str, int] = {}
    for hit in prior:
        suffix = hit["token"].rsplit("_", 1)[-1].rstrip("]")
        if suffix.isdigit():
            counts[hit["kind"]] = max(counts.get(hit["kind"], 0), int(suffix))

    out: list[str] = []
    hits: list[dict] = []
    cursor = 0
    for entity in spans:
        if entity.start < cursor:
            continue
        kind = TOKEN_KIND.get(entity.label)
        if kind is None:
            continue
        value = text[entity.start : entity.end]
        key = f"{kind}:{value}"
        hit = by_value.get(key)
        if hit is None:
            counts[kind] = counts.get(kind, 0) + 1
            hit = {"token": f"[[{kind}_{counts[kind]}]]", "value": value, "kind": kind}
            by_value[key] = hit
        hits.append(hit)
        out.append(text[cursor : entity.start])
        out.append(hit["token"])
        cursor = entity.end
    out.append(text[cursor:])

    unique: list[dict] = []
    seen: set[str] = set()
    for hit in [*prior, *hits]:
        if hit["token"] in seen:
            continue
        seen.add(hit["token"])
        unique.append(hit)
    return "".join(out), unique


def create_app(detector: Detector | None = None, device: str = "unknown") -> FastAPI:
    app = FastAPI(title="Kryptos Moroccan PII service", version="1.0.0")
    origins = _env("ORIGINS")
    allow = [o.strip() for o in origins.split(",")] if origins else DEFAULT_ORIGINS
    app.add_middleware(
        CORSMiddleware,
        allow_origins=allow,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["content-type"],
    )

    @app.exception_handler(RequestValidationError)
    async def validation_error(_request: Request, exc: RequestValidationError) -> JSONResponse:
        # Pydantic includes the rejected input by default; strip it so error
        # responses never echo document text back to logs or telemetry.
        errors = [
            {key: value for key, value in error.items() if key not in {"input", "ctx", "url"}}
            for error in exc.errors()
        ]
        return JSONResponse(status_code=422, content={"detail": errors})

    state: dict[str, object] = {"detector": detector}
    load_lock = threading.Lock()

    def get_detector() -> Detector:
        # The model is loaded lazily on first use. Health probes can overlap
        # while it loads (a load takes >10 s); without the lock each concurrent
        # request would load another 2.8 GB copy and exhaust memory.
        if state["detector"] is None:
            with load_lock:
                if state["detector"] is None:
                    threshold = float(_env("THRESHOLD", "0.5"))
                    state["detector"] = _load_detector(
                        Path(_env("MODEL_DIR", str(DEFAULT_MODEL_DIR))), threshold
                    )
        return state["detector"]  # type: ignore[return-value]

    @app.get("/health")
    def health() -> dict:
        det = get_detector()
        return {
            "ok": True,
            "model": getattr(det, "name", "custom"),
            "device": getattr(det, "device", device),
            "endpoints": ["/detect", "/anonymize"],
        }

    @app.post("/detect", response_model=DetectResponse)
    def detect(req: DetectRequest) -> DetectResponse:
        det = get_detector()
        started = time.perf_counter()
        entities = guard(req.text, _combine_entities(req.text, det))
        ms = (time.perf_counter() - started) * 1000
        return DetectResponse(
            model=getattr(det, "name", "custom"),
            device=getattr(det, "device", device),
            chars=len(req.text),
            entities=[
                EntityOut(
                    label=e.label,
                    kind=TOKEN_KIND.get(e.label, e.label),
                    start=e.start,
                    end=e.end,
                    text=e.text,
                    score=round(float(e.score), 4),
                    source=e.source,
                )
                for e in entities
            ],
            ms=round(ms, 1),
        )

    @app.post("/anonymize", response_model=AnonymizeResponse)
    def anonymize(req: AnonymizeRequest) -> AnonymizeResponse:
        det = get_detector()
        started = time.perf_counter()
        entities = guard(req.text, _combine_entities(req.text, det))
        text, hits = mask(req.text, entities, [h.model_dump() for h in req.prior])
        ms = (time.perf_counter() - started) * 1000
        return AnonymizeResponse(
            model=getattr(det, "name", "custom"),
            text=text,
            hits=[HitOut(**h) for h in hits],
            entities=len(entities),
            ms=round(ms, 1),
        )

    return app


def main() -> None:
    parser = argparse.ArgumentParser(description="Kryptos Moroccan PII service")
    parser.add_argument("--host", default=_env("HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(_env("PORT", str(DEFAULT_PORT))))
    parser.add_argument("--model", default=_env("MODEL_DIR", str(DEFAULT_MODEL_DIR)))
    args = parser.parse_args()
    os.environ["KRYPTOS_MODEL_DIR"] = args.model

    import uvicorn

    uvicorn.run(create_app(), host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
