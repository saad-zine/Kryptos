"""Shared helpers: BIOES labelling, batching, span decoding and span-level metrics."""

from __future__ import annotations

import json
from collections import defaultdict
from pathlib import Path

import torch
from transformers import AutoModelForTokenClassification, AutoTokenizer

from anonymizer.detectors.ner import MODEL_NAME, decode_bioes

MAX_LEN = 256


def read_jsonl(path: Path) -> list[dict]:
    with path.open(encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def load(name_or_path: str, cache_dir: str, device: str):
    tokenizer = AutoTokenizer.from_pretrained(MODEL_NAME, cache_dir=cache_dir)
    dtype = torch.float16 if device == "cuda" else torch.float32
    model = AutoModelForTokenClassification.from_pretrained(name_or_path, cache_dir=cache_dir, dtype=dtype)
    model.to(device)
    return tokenizer, model


def encode(tokenizer, text: str):
    enc = tokenizer(
        text,
        return_offsets_mapping=True,
        truncation=True,
        max_length=MAX_LEN,
    )
    return enc["input_ids"], [tuple(o) for o in enc["offset_mapping"]]


def bioes_labels(offsets, spans, label2id: dict[str, int]) -> list[int]:
    """Tag each token with BIOES for the gold spans; tokens without a char are ignored (-100)."""
    tags = [label2id["O"]] * len(offsets)
    ignore = [start == end for start, end in offsets]
    for span in spans:
        idx = [
            i
            for i, (s, e) in enumerate(offsets)
            if not ignore[i] and s < span["end"] and e > span["start"]
        ]
        if not idx:
            continue
        cat = span["label"]
        if len(idx) == 1:
            tags[idx[0]] = label2id[f"S-{cat}"]
            continue
        tags[idx[0]] = label2id[f"B-{cat}"]
        for i in idx[1:-1]:
            tags[i] = label2id[f"I-{cat}"]
        tags[idx[-1]] = label2id[f"E-{cat}"]
    return [-100 if ignore[i] else tags[i] for i in range(len(offsets))]


def predict_spans(model, tokenizer, text: str, device: str) -> set[tuple[int, int, str]]:
    ids, offsets = encode(tokenizer, text)
    with torch.inference_mode():
        logits = model(input_ids=torch.tensor([ids], device=device)).logits[0].float()
    pred = logits.argmax(-1).tolist()
    spans = decode_bioes(offsets, pred, model.config.id2label)
    out = set()
    for s in spans:
        start, end = s.start, s.end
        while start < end and text[start].isspace():
            start += 1
        while end > start and text[end - 1].isspace():
            end -= 1
        if start < end:
            out.add((start, end, s.label))
    return out


def gold_set(example: dict) -> set[tuple[int, int, str]]:
    return {(s["start"], s["end"], s["label"]) for s in example["spans"]}


def metrics(rows: list[dict], predictions: list[set]) -> dict:
    """Exact span + label match. Returns per-label P/R/F1 and micro/macro averages."""
    tp: dict[str, int] = defaultdict(int)
    fp: dict[str, int] = defaultdict(int)
    fn: dict[str, int] = defaultdict(int)
    for row, pred in zip(rows, predictions, strict=True):
        gold = gold_set(row)
        for item in pred & gold:
            tp[item[2]] += 1
        for item in pred - gold:
            fp[item[2]] += 1
        for item in gold - pred:
            fn[item[2]] += 1

    labels = sorted(set(tp) | set(fp) | set(fn))
    per_label = {}
    for label in labels:
        p = tp[label] / (tp[label] + fp[label]) if tp[label] + fp[label] else 0.0
        r = tp[label] / (tp[label] + fn[label]) if tp[label] + fn[label] else 0.0
        f = 2 * p * r / (p + r) if p + r else 0.0
        per_label[label] = {"precision": round(p, 4), "recall": round(r, 4), "f1": round(f, 4), "support": tp[label] + fn[label]}

    T, F, N = sum(tp.values()), sum(fp.values()), sum(fn.values())
    mp = T / (T + F) if T + F else 0.0
    mr = T / (T + N) if T + N else 0.0
    micro_f1 = 2 * mp * mr / (mp + mr) if mp + mr else 0.0
    macro_f1 = sum(v["f1"] for v in per_label.values()) / len(per_label) if per_label else 0.0
    return {
        "micro": {"precision": round(mp, 4), "recall": round(mr, 4), "f1": round(micro_f1, 4)},
        "macro_f1": round(macro_f1, 4),
        "per_label": per_label,
    }
