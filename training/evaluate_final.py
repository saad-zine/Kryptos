"""Final scoreboard: base vs fine-tuned, hand-written vs synthetic held-out.

Writes training/results_v2.json. Run with the detection service stopped (the
GPU does not hold two 1.4B checkpoints at once on a 4 GB card).
"""

from __future__ import annotations

import json
from pathlib import Path

from transformers import AutoTokenizer

from anonymizer.detectors.ner import MODEL_CACHE_DIR, MODEL_NAME
from anonymizer.service import GUARDED_LABELS, STOPWORDS, guard
from training.common import load, metrics, predict_spans, read_jsonl

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "training" / "results_v2.json"


def score(rows: list[dict], model_path: str) -> dict:
    tokenizer = AutoTokenizer.from_pretrained(model_path, cache_dir=str(MODEL_CACHE_DIR))
    _, model = load(model_path, str(MODEL_CACHE_DIR), "cuda")
    model.eval()
    preds = [predict_spans(model, tokenizer, row["text"], "cuda") for row in rows]
    result = metrics(rows, preds)
    return {
        "micro": result["micro"],
        "macro_f1": result["macro_f1"],
        "per_label": {k: v for k, v in result["per_label"].items() if v["support"]},
    }


class Span:
    """Adapter so the service guard can be applied to (start, end, label) tuples."""

    def __init__(self, start: int, end: int, label: str) -> None:
        self.start, self.end, self.label = start, end, label


def score_guarded(rows: list[dict], model_path: str) -> dict:
    tokenizer = AutoTokenizer.from_pretrained(model_path, cache_dir=str(MODEL_CACHE_DIR))
    _, model = load(model_path, str(MODEL_CACHE_DIR), "cuda")
    model.eval()
    preds = []
    dropped = 0
    for row in rows:
        spans = predict_spans(model, tokenizer, row["text"], "cuda")
        kept = guard(row["text"], [Span(*span) for span in spans])
        dropped += len(spans) - len(kept)
        preds.append({(s.start, s.end, s.label) for s in kept})
    result = metrics(rows, preds)
    return {
        "dropped": dropped,
        "micro": result["micro"],
        "macro_f1": result["macro_f1"],
        "per_label": {k: v for k, v in result["per_label"].items() if v["support"]},
    }


def main() -> None:
    handwritten = read_jsonl(ROOT / "training/data/handwritten.jsonl")
    synthetic = read_jsonl(ROOT / "training/data/test.jsonl")
    report = {
        "base": {"handwritten": score(handwritten, MODEL_NAME)},
        "v2": {
            "handwritten": score(handwritten, str(ROOT / "training/model_v2")),
            "synthetic": score(synthetic, str(ROOT / "training/model_v2")),
            "handwritten_guarded": score_guarded(handwritten, str(ROOT / "training/model_v2")),
        },
        "guard_words": len(STOPWORDS),
        "guard_labels": sorted(GUARDED_LABELS),
    }
    OUT.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf8")
    for model_name, splits in report.items():
        if not isinstance(splits, dict):
            continue
        for split, result in splits.items():
            if isinstance(result, dict) and "micro" in result:
                print(model_name, split, json.dumps(result["micro"]), flush=True)
    print("wrote", OUT)


if __name__ == "__main__":
    main()
