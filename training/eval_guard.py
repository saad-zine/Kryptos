"""Re-score the fine-tuned model with the service's stop-word guard applied.

The head occasionally tags a sentence-initial verb or a capitalised common noun
as a person ("Peux", "Card"). Those are single tokens from a closed list, so the
service drops them before returning spans. This script measures what that guard
costs on the hand-written set (it should not remove real names).
"""

from __future__ import annotations

import json
import unicodedata
from pathlib import Path

from transformers import AutoTokenizer

from anonymizer.detectors.ner import MODEL_CACHE_DIR
from anonymizer.service import GUARDED_LABELS, STOPWORDS
from training.common import load, metrics, predict_spans, read_jsonl

ROOT = Path(__file__).resolve().parents[1]
GUARDED = set(GUARDED_LABELS)


def norm(value: str) -> str:
    return "".join(
        c for c in unicodedata.normalize("NFD", value.lower()) if unicodedata.category(c) != "Mn"
    )


STOP = {norm(w) for w in STOPWORDS}


def keep(text: str, spans: set[tuple[int, int, str]]) -> set[tuple[int, int, str]]:
    out = set()
    for start, end, label in spans:
        value = text[start:end]
        if label in GUARDED and len(value.split()) == 1 and norm(value) in STOP:
            continue
        out.add((start, end, label))
    return out


def main() -> None:
    rows = read_jsonl(ROOT / "training/data/handwritten.jsonl")
    tokenizer = AutoTokenizer.from_pretrained(str(ROOT / "training/model_v2"), cache_dir=str(MODEL_CACHE_DIR))
    _, model = load(str(ROOT / "training/model_v2"), str(MODEL_CACHE_DIR), "cuda")
    model.eval()
    raw = [predict_spans(model, tokenizer, row["text"], "cuda") for row in rows]
    guarded = [keep(row["text"], spans) for row, spans in zip(rows, raw, strict=True)]

    before = metrics(rows, raw)["micro"]
    after = metrics(rows, guarded)["micro"]
    dropped = sum(len(a) - len(b) for a, b in zip(raw, guarded, strict=True))
    print("guard: dropped", dropped, "single-word person spans")
    print("micro before", json.dumps(before))
    print("micro after ", json.dumps(after))
    Path(ROOT / "training/results_guard.json").write_text(
        json.dumps({"dropped": dropped, "before": before, "after": after}, indent=2),
        encoding="utf8",
    )


if __name__ == "__main__":
    main()
