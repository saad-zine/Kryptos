"""Score the base OpenMed model and the fine-tuned model on the held-out Moroccan test split."""

from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

import torch

from anonymizer.detectors.ner import MODEL_CACHE_DIR, MODEL_NAME
from training.common import load, metrics, predict_spans, read_jsonl

ROOT = Path(__file__).resolve().parent


def evaluate_model(name_or_path: str, tokenizer_name: str, rows, device: str) -> dict:
    from transformers import AutoTokenizer

    tokenizer = AutoTokenizer.from_pretrained(tokenizer_name, cache_dir=str(MODEL_CACHE_DIR))
    _, model = load(name_or_path, str(MODEL_CACHE_DIR), device)
    model.eval()
    t0 = time.time()
    preds = [predict_spans(model, tokenizer, row["text"], device) for row in rows]
    result = metrics(rows, preds)
    result["seconds"] = round(time.time() - t0, 1)
    return result


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", default=str(ROOT / "data"))
    parser.add_argument("--model", default=str(ROOT / "model"))
    parser.add_argument("--split", default="test")
    parser.add_argument("--out", default=str(ROOT / "results.json"))
    args = parser.parse_args()

    device = "cuda" if torch.cuda.is_available() else "cpu"
    rows = read_jsonl(Path(args.data) / f"{args.split}.jsonl")
    print(f"device={device} split={args.split} n={len(rows)}", flush=True)

    base = evaluate_model(MODEL_NAME, MODEL_NAME, rows, device)
    print("base micro F1:", base["micro"], flush=True)
    tuned = evaluate_model(args.model, args.model, rows, device)
    print("fine-tuned micro F1:", tuned["micro"], flush=True)

    report = {"split": args.split, "n_examples": len(rows), "base": base, "finetuned": tuned}
    Path(args.out).write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"wrote {args.out}", flush=True)


if __name__ == "__main__":
    main()
