"""Latency and throughput benchmark for the Moroccan PII detector.

Measures the same model twice:

* in-process  - `NerDetector.detect()` directly on CUDA (no HTTP)
* over HTTP   - POST /detect to the local service (includes JSON + loopback)

Reports p50 / p95 wall time per document and characters per second. Documents
come from the held-out synthetic test split, at three lengths, so the numbers
cover the chunking path for long inputs.

Run:  python -m training.bench                # service must be on :8123
      python -m training.bench --offline      # skip the HTTP half
"""

from __future__ import annotations

import argparse
import json
import statistics
import time
import urllib.request
from pathlib import Path

from anonymizer.detectors.ner import MODEL_CACHE_DIR, NerDetector

ROOT = Path(__file__).resolve().parents[1]
MODEL_DIR = ROOT / "training" / "model_v2"
OUT = ROOT / "training" / "bench.json"
SERVICE = "http://127.0.0.1:8123/detect"


def pick_docs() -> list[dict]:
    rows = [json.loads(line) for line in (ROOT / "training/data/test.jsonl").read_text("utf8").splitlines()]
    rows.sort(key=lambda r: len(r["text"]))
    short = next(r for r in rows if 80 <= len(r["text"]) <= 160)
    long_text = "\n\n".join(r["text"] for r in rows[:40])
    return [
        {"name": "short", "chars": len(short["text"]), "text": short["text"]},
        {"name": "medium", "chars": 1200, "text": long_text[:1200]},
        {"name": "long", "chars": 6000, "text": long_text[:6000]},
    ]


def pct(values: list[float], p: float) -> float:
    ordered = sorted(values)
    index = min(len(ordered) - 1, int(round((p / 100) * (len(ordered) - 1))))
    return ordered[index]


def time_calls(fn, runs: int) -> list[float]:
    samples = []
    for _ in range(runs):
        started = time.perf_counter()
        fn()
        samples.append((time.perf_counter() - started) * 1000)
    return samples


def summarise(name: str, chars: int, samples: list[float]) -> dict:
    median = statistics.median(samples)
    return {
        "doc": name,
        "chars": chars,
        "runs": len(samples),
        "p50_ms": round(median, 1),
        "p95_ms": round(pct(samples, 95), 1),
        "chars_per_s": round(chars / (median / 1000), 1),
    }


def http_detect(text: str) -> int:
    body = json.dumps({"text": text}).encode()
    request = urllib.request.Request(
        SERVICE, data=body, headers={"content-type": "application/json"}, method="POST"
    )
    with urllib.request.urlopen(request, timeout=120) as response:
        payload = json.loads(response.read())
    return len(payload["entities"])


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--runs", type=int, default=15)
    parser.add_argument("--offline", action="store_true", help="skip the HTTP half")
    parser.add_argument("--http-only", action="store_true", help="skip loading the model")
    args = parser.parse_args()

    docs = pick_docs()
    report: dict = {"runs": args.runs}

    if not args.http_only:
        detector = NerDetector(cache_dir=str(MODEL_CACHE_DIR), model_name=str(MODEL_DIR))
        for doc in docs:  # warm-up: first call includes CUDA kernel selection
            detector.detect(doc["text"])

        report = {
            "model": str(MODEL_DIR.relative_to(ROOT)),
            "device": detector.device,
            "torch_dtype": str(detector.model.dtype),
            "threshold": detector.confidence_threshold,
            "runs": args.runs,
            "direct": [],
            "http": [],
        }

        for doc in docs:
            samples = time_calls(lambda d=doc: detector.detect(d["text"]), args.runs)
            entity_count = len(detector.detect(doc["text"]))
            row = summarise(doc["name"], doc["chars"], samples)
            row["entities"] = entity_count
            report["direct"].append(row)
            print("direct", row, flush=True)

        if detector.device == "cuda":
            import torch

            report["peak_vram_mb"] = round(torch.cuda.max_memory_allocated() / 1024**2, 1)
            report["gpu"] = torch.cuda.get_device_name(0)

    if not args.offline:
        for doc in docs:
            try:
                http_detect(doc["text"])
            except OSError as error:
                report["http_error"] = str(error)
                print("http unavailable:", error, flush=True)
                break
        else:
            for doc in docs:
                samples = time_calls(lambda d=doc: http_detect(d["text"]), args.runs)
                row = summarise(doc["name"], doc["chars"], samples)
                report.setdefault("http", []).append(row)
                print("http  ", row, flush=True)

    if OUT.exists() and args.http_only:
        previous = json.loads(OUT.read_text("utf8"))
        previous["http"] = report.get("http", [])
        previous["http_runs"] = args.runs
        report = previous

    OUT.write_text(json.dumps(report, indent=2), encoding="utf8")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
