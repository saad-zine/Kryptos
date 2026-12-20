"""Local OCR benchmark for Arabic, French and English documents.

Compares the previous English-only EasyOCR baseline with the multilingual
RapidOCR (Latin) + EasyOCR (Arabic) engine, with and without local
preprocessing. Metrics are CER, WER, field recall and latency on the
deterministic synthetic fixture matrix in ``tests/fixtures/ocr/``.

Nothing leaves the machine and no OCR text is written to the report by
default. Fixtures are synthetic (fictional identities).

Usage::

    uv run python training/ocr_bench.py
    uv run python training/ocr_bench.py --configs multilingual_raw multilingual_preprocessed
"""

from __future__ import annotations

import argparse
import json
import re
import time
import unicodedata
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any, Protocol

from anonymizer.imaging.documents import load_page_images
from anonymizer.imaging.ocr_engine import EasyOcrEngine
from anonymizer.imaging.preprocess import preprocess
from anonymizer.imaging.rapidocr_engine import build_ocr_engine

PROJECT_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_MANIFEST = PROJECT_ROOT / "tests" / "fixtures" / "ocr" / "manifest.json"
DEFAULT_OUTPUT = PROJECT_ROOT / "training" / "ocr_bench.json"
SCHEMA_VERSION = 1

BENCHMARK_CONFIGS: dict[str, dict[str, Any]] = {
    "baseline_eng_only_raw": {
        "description": "EasyOCR with English only on raw pages (previous eng-only baseline).",
        "engine": "easyocr",
        "languages": ["en"],
        "preprocess": False,
    },
    "multilingual_raw": {
        "description": "RapidOCR PP-OCRv5 Latin + EasyOCR Arabic (fr/en/ar) on raw pages.",
        "engine": "factory",
        "languages": ["fr", "en", "ar"],
        "preprocess": False,
    },
    "multilingual_preprocessed": {
        "description": (
            "RapidOCR PP-OCRv5 Latin + EasyOCR Arabic (fr/en/ar) with local "
            "preprocessing: EXIF-aware input, bounded resize, projection-profile "
            "deskew, conditional median denoise and CLAHE contrast."
        ),
        "engine": "factory",
        "languages": ["fr", "en", "ar"],
        "preprocess": True,
    },
}

# Target thresholds derived from the recorded baseline (safe, conservative).
TARGETS: dict[str, float] = {
    "arabic_cer_relative_reduction_min": 0.50,
    "french_cer_relative_reduction_min": 0.15,
    "english_cer_regression_max_absolute": 0.05,
    "field_recall_gain_min": 0.10,
}

_ARABIC_MARKS = re.compile(r"[\u064B-\u065F\u0670\u06D6-\u06ED]")
_ARABIC_TATWEEL = "\u0640"


class ReadableEngine(Protocol):
    def read(self, image: Any, transform: Any | None = None) -> Any:
        ...


EngineFactory = Callable[[], ReadableEngine]
ImageLoader = Callable[[Path], list[Any]]


def normalize_text(text: str) -> str:
    """Normalise Arabic/Latin text for CER, WER and field matching.

    Keeps letters and digits (accents on French letters are preserved),
    case-folds Latin, drops Arabic diacritics/tatweel and turns punctuation
    and whitespace into single spaces. Never modifies the original string.
    """
    normalised = unicodedata.normalize("NFKC", text or "")
    normalised = _ARABIC_MARKS.sub("", normalised).replace(_ARABIC_TATWEEL, "")
    normalised = normalised.casefold()
    kept: list[str] = []
    for character in normalised:
        category = unicodedata.category(character)
        if category[0] in {"L", "N"} or category in {"Mn", "Mc"}:
            kept.append(character)
        else:
            kept.append(" ")
    return " ".join("".join(kept).split())


def tokenize(text: str) -> list[str]:
    normalised = normalize_text(text)
    return normalised.split() if normalised else []


def levenshtein_distance(reference: Sequence[Any], hypothesis: Sequence[Any]) -> int:
    """Unit-cost edit distance between two sequences (characters or tokens)."""
    if not reference:
        return len(hypothesis)
    if not hypothesis:
        return len(reference)
    previous = list(range(len(hypothesis) + 1))
    for row, ref_item in enumerate(reference, start=1):
        current = [row] + [0] * len(hypothesis)
        for column, hyp_item in enumerate(hypothesis, start=1):
            substitution = previous[column - 1] + (ref_item != hyp_item)
            insertion = current[column - 1] + 1
            deletion = previous[column] + 1
            current[column] = min(substitution, insertion, deletion)
        previous = current
    return previous[-1]


def character_error_rate(reference: str, hypothesis: str) -> float:
    ref = normalize_text(reference)
    hyp = normalize_text(hypothesis)
    if not ref:
        return 0.0 if not hyp else 1.0
    return levenshtein_distance(ref, hyp) / len(ref)


def word_error_rate(reference: str, hypothesis: str) -> float:
    ref = tokenize(reference)
    hyp = tokenize(hypothesis)
    if not ref:
        return 0.0 if not hyp else 1.0
    return levenshtein_distance(ref, hyp) / len(ref)


def field_recall(fields: Sequence[str], hypothesis: str) -> float | None:
    if not fields:
        return None
    haystack = normalize_text(hypothesis)
    hits = sum(1 for field in fields if normalize_text(field) in haystack)
    return hits / len(fields)


def score_text(reference: str, hypothesis: str, fields: Sequence[str]) -> dict[str, Any]:
    recall = field_recall(fields, hypothesis)
    return {
        "cer": round(character_error_rate(reference, hypothesis), 6),
        "wer": round(word_error_rate(reference, hypothesis), 6),
        "field_recall": None if recall is None else round(recall, 6),
    }


def _default_engine_factory(config: Mapping[str, Any]) -> ReadableEngine:
    languages = tuple(config["languages"])
    if config["engine"] == "easyocr":
        return EasyOcrEngine(languages=languages)
    return build_ocr_engine(languages)


def _fixture_pages(fixture: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    pages = fixture.get("pages")
    if not isinstance(pages, list) or not pages:
        raise ValueError(f"fixture {fixture.get('id')!r} has no pages")
    return pages


def _run_fixture(
    engine: ReadableEngine,
    fixture: Mapping[str, Any],
    fixture_root: Path,
    config: Mapping[str, Any],
    *,
    loader: ImageLoader,
    clock: Callable[[], float],
    include_text: bool,
) -> dict[str, Any]:
    expected_pages = _fixture_pages(fixture)
    images = loader(fixture_root / fixture["file"])
    if len(images) != len(expected_pages):
        raise ValueError(
            f"fixture {fixture.get('id')!r}: expected {len(expected_pages)} page(s), "
            f"loaded {len(images)}"
        )

    texts: list[str] = []
    all_steps: list[str] = []
    latency = 0.0
    errors: list[str] = []
    for image in images:
        started = clock()
        steps: list[str] = []
        try:
            if config.get("preprocess"):
                prepared = preprocess(image, deskew=True, denoise=True)
                steps = list(prepared.steps)
                result = engine.read(prepared.image, transform=prepared.transform)
            else:
                result = engine.read(image)
            text = str(result.text or "")
        except Exception as exc:  # noqa: BLE001 - benchmark records failures
            errors.append(type(exc).__name__)
            text = ""
        latency += clock() - started
        texts.append(text)
        all_steps.append(" | ".join(steps) if steps else "")

    reference = "\n".join(str(page.get("transcript", "")) for page in expected_pages)
    hypothesis = "\n".join(texts)
    fields = [
        str(field)
        for page in expected_pages
        for field in (page.get("fields") or [])
    ]
    metrics = score_text(reference, hypothesis, fields)
    record: dict[str, Any] = {
        **metrics,
        "latency_seconds": round(latency, 4),
        "pages": len(images),
        "languages": list(fixture.get("languages", [])),
        "kind": fixture.get("kind", ""),
    }
    if config.get("preprocess"):
        record["preprocess_steps"] = all_steps
    if errors:
        record["errors"] = errors
    if include_text:
        record["hypothesis"] = hypothesis
    return record


def run_benchmark(
    manifest: Mapping[str, Any],
    fixture_root: Path | str,
    *,
    config_names: Sequence[str] | None = None,
    configs: Mapping[str, Mapping[str, Any]] = BENCHMARK_CONFIGS,
    engine_factories: Mapping[str, EngineFactory] | None = None,
    loader: ImageLoader = load_page_images,
    clock: Callable[[], float] = time.perf_counter,
    include_text: bool = False,
) -> dict[str, Any]:
    """Run the benchmark and return a JSON-serialisable report."""
    root = Path(fixture_root)
    names = list(config_names or configs.keys())
    unknown = [name for name in names if name not in configs]
    if unknown:
        raise ValueError(f"unknown benchmark config(s): {', '.join(unknown)}")

    fixtures = list(manifest.get("fixtures", []))
    results: dict[str, Any] = {}
    for name in names:
        config = configs[name]
        if engine_factories is not None:
            if name not in engine_factories:
                raise ValueError(f"missing engine factory for {name!r}")
            engine = engine_factories[name]()
        else:
            engine = _default_engine_factory(config)

        per_fixture: dict[str, Any] = {}
        for fixture in fixtures:
            fixture_id = str(fixture["id"])
            per_fixture[fixture_id] = _run_fixture(
                engine,
                fixture,
                root,
                config,
                loader=loader,
                clock=clock,
                include_text=include_text,
            )

        cers = [float(item["cer"]) for item in per_fixture.values()]
        wers = [float(item["wer"]) for item in per_fixture.values()]
        recalls = [
            float(item["field_recall"])
            for item in per_fixture.values()
            if item["field_recall"] is not None
        ]
        results[name] = {
            "description": config.get("description", ""),
            "languages": list(config.get("languages", [])),
            "preprocess": bool(config.get("preprocess", False)),
            "fixture_count": len(per_fixture),
            "page_count": sum(int(item["pages"]) for item in per_fixture.values()),
            "mean_cer": round(sum(cers) / len(cers), 6) if cers else None,
            "mean_wer": round(sum(wers) / len(wers), 6) if wers else None,
            "mean_field_recall": (
                round(sum(recalls) / len(recalls), 6) if recalls else None
            ),
            "total_latency_seconds": round(
                sum(float(item["latency_seconds"]) for item in per_fixture.values()), 4
            ),
            "fixtures": per_fixture,
        }

    return _assemble_report(results)


def _assemble_report(
    results: Mapping[str, Any],
    config_order: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Build the comparison table and report wrapper around ``results``."""
    ordered_names = list(config_order or results.keys())
    ordered_results = {name: results[name] for name in ordered_names if name in results}
    baseline_name = (
        "baseline_eng_only_raw" if "baseline_eng_only_raw" in ordered_results else None
    )
    comparison: list[dict[str, Any]] = []
    baseline = ordered_results.get(baseline_name) if baseline_name else None
    for name, result in ordered_results.items():
        row: dict[str, Any] = {
            "config": name,
            "mean_cer": result["mean_cer"],
            "mean_wer": result["mean_wer"],
            "mean_field_recall": result["mean_field_recall"],
            "total_latency_seconds": result["total_latency_seconds"],
        }
        if baseline is not None and name != baseline_name:
            if result["mean_cer"] is not None and baseline["mean_cer"] is not None:
                row["cer_delta_vs_baseline"] = round(
                    result["mean_cer"] - baseline["mean_cer"], 6
                )
            if result["mean_wer"] is not None and baseline["mean_wer"] is not None:
                row["wer_delta_vs_baseline"] = round(
                    result["mean_wer"] - baseline["mean_wer"], 6
                )
            if (
                result["mean_field_recall"] is not None
                and baseline["mean_field_recall"] is not None
            ):
                row["field_recall_delta_vs_baseline"] = round(
                    result["mean_field_recall"] - baseline["mean_field_recall"], 6
                )
        comparison.append(row)

    return {
        "schema_version": SCHEMA_VERSION,
        "description": (
            "Local OCR benchmark on synthetic fixtures (fictional identities, "
            "no real PII). Lower CER/WER is better; higher field recall is better."
        ),
        "manifest": "tests/fixtures/ocr/manifest.json",
        "targets": dict(TARGETS),
        "baseline": baseline_name,
        "comparison": comparison,
        "results": ordered_results,
    }


def _load_manifest(path: Path) -> dict[str, Any]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not isinstance(data.get("fixtures"), list):
        raise ValueError("manifest must contain a 'fixtures' list")
    return data


def _merge_report(
    report: Mapping[str, Any],
    existing: Mapping[str, Any] | None,
) -> dict[str, Any]:
    """Keep results from ``existing`` for configs not run in this pass."""
    if not isinstance(existing, Mapping):
        return dict(report)
    if existing.get("schema_version") != report.get("schema_version"):
        return dict(report)
    if existing.get("manifest") != report.get("manifest"):
        return dict(report)
    old_results = existing.get("results")
    if not isinstance(old_results, Mapping):
        return dict(report)

    new_results = report["results"]
    merged = {
        name: new_results[name] if name in new_results else old_results[name]
        for name in BENCHMARK_CONFIGS
        if name in new_results or name in old_results
    }
    return _assemble_report(merged, tuple(BENCHMARK_CONFIGS))


def _read_existing_report(path: Path) -> Mapping[str, Any] | None:
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, Mapping) else None


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--fixtures-root", type=Path, default=None)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument(
        "--configs",
        nargs="+",
        choices=sorted(BENCHMARK_CONFIGS),
        default=None,
        help=(
            "Subset of benchmark configurations to run. Results are merged "
            "into an existing report unless --replace is given."
        ),
    )
    parser.add_argument(
        "--replace",
        action="store_true",
        help="Overwrite the output instead of merging a --configs subset into it.",
    )
    parser.add_argument("--include-text", action="store_true")
    args = parser.parse_args(argv)

    manifest = _load_manifest(args.manifest)
    fixture_root = args.fixtures_root or args.manifest.parent
    report = run_benchmark(
        manifest,
        fixture_root,
        config_names=args.configs,
        include_text=args.include_text,
    )
    if args.configs and not args.replace:
        report = _merge_report(report, _read_existing_report(args.output))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    print("config                       CER      WER    fields   latency(s)")  # noqa: T201
    for row in report["comparison"]:
        cer = f"{row['mean_cer']:.3f}" if row["mean_cer"] is not None else "-"
        wer = f"{row['mean_wer']:.3f}" if row["mean_wer"] is not None else "-"
        fields = (
            f"{row['mean_field_recall']:.3f}"
            if row["mean_field_recall"] is not None
            else "-"
        )
        print(  # noqa: T201
            f"{row['config']:<28} {cer:>7} {wer:>7} {fields:>8} "
            f"{row['total_latency_seconds']:>10.2f}"
        )
    print(f"Wrote {args.output}")  # noqa: T201
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
