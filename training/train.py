"""Fine-tune the OpenMed privacy-filter token classifier on the Moroccan synthetic data."""

from __future__ import annotations

import argparse
import json
import math
import random
import time
from pathlib import Path

import torch
from transformers import get_linear_schedule_with_warmup

from anonymizer.detectors.ner import MODEL_CACHE_DIR, MODEL_NAME
from training.common import bioes_labels, encode, load, read_jsonl

ROOT = Path(__file__).resolve().parent


def batches(rows, tokenizer, label2id, batch_size, shuffle, rng):
    items = []
    for row in rows:
        ids, offsets = encode(tokenizer, row["text"])
        labels = bioes_labels(offsets, row["spans"], label2id)
        items.append((ids, labels))
    order = list(range(len(items)))
    if shuffle:
        rng.shuffle(order)
    for start in range(0, len(order), batch_size):
        chunk = [items[i] for i in order[start : start + batch_size]]
        width = max(len(ids) for ids, _ in chunk)
        input_ids = torch.full((len(chunk), width), tokenizer.pad_token_id, dtype=torch.long)
        labels = torch.full((len(chunk), width), -100, dtype=torch.long)
        attn = torch.zeros((len(chunk), width), dtype=torch.long)
        for j, (ids, lab) in enumerate(chunk):
            input_ids[j, : len(ids)] = torch.tensor(ids)
            labels[j, : len(lab)] = torch.tensor(lab)
            attn[j, : len(ids)] = 1
        yield input_ids, attn, labels


def run_epoch(model, batch_iter, optimizer, scheduler, scaler, device):
    model.train()
    total, steps = 0.0, 0
    for input_ids, attn, labels in batch_iter:
        input_ids, attn, labels = input_ids.to(device), attn.to(device), labels.to(device)
        with torch.autocast(device_type="cuda", dtype=torch.float16, enabled=device == "cuda"):
            out = model(input_ids=input_ids, attention_mask=attn, labels=labels)
        optimizer.zero_grad(set_to_none=True)
        scaler.scale(out.loss).backward()
        scaler.unscale_(optimizer)
        torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        scaler.step(optimizer)
        scaler.update()
        scheduler.step()
        total += float(out.loss)
        steps += 1
    return total / max(steps, 1)


@torch.inference_mode()
def dev_loss(model, batch_iter, device):
    model.eval()
    total, steps = 0.0, 0
    for input_ids, attn, labels in batch_iter:
        with torch.autocast(device_type="cuda", dtype=torch.float16, enabled=device == "cuda"):
            out = model(input_ids=input_ids.to(device), attention_mask=attn.to(device), labels=labels.to(device))
        total += float(out.loss)
        steps += 1
    return total / max(steps, 1)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", default=str(ROOT / "data"))
    parser.add_argument("--out", default=str(ROOT / "model"))
    parser.add_argument("--epochs", type=int, default=3)
    parser.add_argument("--lr", type=float, default=1e-3)
    parser.add_argument("--batch-size", type=int, default=8)
    parser.add_argument("--seed", type=int, default=7)
    args = parser.parse_args()

    torch.manual_seed(args.seed)
    rng = random.Random(args.seed)
    device = "cuda" if torch.cuda.is_available() else "cpu"
    print(f"device={device}", flush=True)

    data = Path(args.data)
    train_rows = read_jsonl(data / "train.jsonl")
    val_rows = read_jsonl(data / "val.jsonl")

    tokenizer, model = load(MODEL_NAME, str(MODEL_CACHE_DIR), device)
    label2id = {v: int(k) for k, v in model.config.id2label.items()}
    for name, param in model.named_parameters():
        param.requires_grad = name.startswith("score.")
    model.score.float()
    trainable = [p for p in model.parameters() if p.requires_grad]
    n_total = sum(p.numel() for p in model.parameters())
    n_train = sum(p.numel() for p in trainable)
    print(f"params={n_total / 1e6:.1f}M trainable={n_train / 1e3:.1f}k train={len(train_rows)} val={len(val_rows)}", flush=True)

    optimizer = torch.optim.AdamW(trainable, lr=args.lr, weight_decay=0.01)
    steps_per_epoch = math.ceil(len(train_rows) / args.batch_size)
    scheduler = get_linear_schedule_with_warmup(
        optimizer, num_warmup_steps=int(0.06 * steps_per_epoch * args.epochs), num_training_steps=steps_per_epoch * args.epochs
    )
    scaler = torch.amp.GradScaler("cuda", enabled=device == "cuda")

    history = []
    for epoch in range(1, args.epochs + 1):
        t0 = time.time()
        train_iter = batches(train_rows, tokenizer, label2id, args.batch_size, True, rng)
        train_loss = run_epoch(model, train_iter, optimizer, scheduler, scaler, device)
        val_iter = batches(val_rows, tokenizer, label2id, args.batch_size, False, rng)
        val = dev_loss(model, val_iter, device)
        history.append({"epoch": epoch, "train_loss": round(train_loss, 4), "val_loss": round(val, 4), "seconds": round(time.time() - t0)})
        print(json.dumps(history[-1]), flush=True)

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    model.save_pretrained(out)
    tokenizer.save_pretrained(out)
    (out / "train_history.json").write_text(json.dumps(history, indent=2), encoding="utf-8")
    print(f"saved to {out}", flush=True)


if __name__ == "__main__":
    main()
