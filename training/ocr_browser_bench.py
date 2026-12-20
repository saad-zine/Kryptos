"""Browser OCR benchmark on the synthetic Arabic/French/English fixture matrix.

Measures the Tesseract.js path shipped by the web app, using the same
``web/src/lib/ocr/preprocess.ts`` pixel pipeline the browser runs. The harness
rasterises each fixture page to raw RGBA locally, invokes
``training/ocr_browser_bench.mjs`` once per configuration (so the worker and
language data stay warm), and records CER, WER, field recall and latency.

Configurations:
* ``tesseract_eng_raw`` - previous English-only Tesseract baseline, no preprocessing.
* ``tesseract_multi_raw`` - eng+fra+ara on raw pages.
* ``tesseract_multi_preprocessed`` - eng+fra+ara with the browser preprocessing
  path (resize, deskew, conditional denoise, CLAHE).

Nothing leaves the machine beyond the normal Tesseract.js model download; the
fixtures are synthetic with fictional identities. Run with::

    .venv/Scripts/python.exe training/ocr_browser_bench.py --runs 1
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import tempfile
import time
import unicodedata
from collections import defaultdict
from difflib import SequenceMatcher
from pathlib import Path

from PIL import Image, ImageOps

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_MANIFEST = ROOT / "tests" / "fixtures" / "ocr" / "manifest.json"
DEFAULT_OUTPUT = ROOT / "training" / "ocr_browser_bench.json"
RUNNER = ROOT / "training" / "ocr_browser_bench.mjs"
SCHEMA_VERSION = 1

CONFIGS: dict[str, dict[str, object]] = {
    "tesseract_eng_raw": {
        "lang": "eng",
        "mode": "raw",
        "description": "Tesseract.js eng only on raw pages (previous baseline).",
    },
    "tesseract_multi_raw": {
        "lang": "eng+fra+ara",
        "mode": "raw",
        "description": "Tesseract.js eng+fra+ara on raw pages.",
    },
    "tesseract_multi_preprocessed": {
        "lang": "eng+fra+ara",
        "mode": "preprocessed",
        "description": (
            "Tesseract.js eng+fra+ara with browser preprocessing: bounded resize, "
            "projection-profile deskew, conditional median denoise and CLAHE contrast."
        ),
    },
}

_ARABIC_MARKS = re.compile(r"[\u064B-\u065F\u0670\u06D6-\u06ED]")
_ARABIC_TATWEEL = "\u0640"


def normalize_text(text: str) -> str:
    """Case-fold, strip Arabic diacritics and punctuation; keep letters/digits."""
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


def levenshtein(reference: list[str], hypothesis: list[str]) -> int:
    if not reference:
        return len(hypothesis)
    if not hypothesis:
        return len(reference)
    previous = list(range(len(hypothesis) + 1))
    for row, ref_item in enumerate(reference, 1):
        current = [row] + [0] * len(hypothesis)
        for column, hyp_item in enumerate(hypothesis, 1):
            current[column] = min(
                previous[column - 1] + (ref_item != hyp_item),
                current[column - 1] + 1,
                previous[column] + 1,
            )
        previous = current
    return previous[-1]


def character_error_rate(reference: str, hypothesis: str) -> float:
    ref = normalize_text(reference)
    hyp = normalize_text(hypothesis)
    if not ref:
        return 0.0 if not hyp else 1.0
    return levenshtein(list(ref), list(hyp)) / len(ref)


def word_error_rate(reference: str, hypothesis: str) -> float:
    ref = tokenize(reference)
    hyp = tokenize(hypothesis)
    if not ref:
        return 0.0 if not hyp else 1.0
    return levenshtein(ref, hyp) / len(ref)


def best_line_ratio(field: str, ocr_lines: list[str]) -> float:
    needle = normalize_text(field)
    best = 0.0
    for line in ocr_lines:
        ratio = SequenceMatcher(None, needle, normalize_text(line)).ratio()
        if ratio > best:
            best = ratio
    return best


def field_matches(field: str, ocr_text: str, ocr_lines: list[str]) -> bool:
    needle = normalize_text(field)
    if needle and needle in normalize_text(ocr_text):
        return True
    return best_line_ratio(field, ocr_lines) >= 0.85


def load_pages(manifest_path: Path, fixtures: list[str] | None) -> list[dict]:
    manifest = json.loads(manifest_path.read_text("utf8"))
    fixtures_dir = manifest_path.parent
    pages: list[dict] = []
    for fixture in manifest["fixtures"]:
        if fixtures and fixture["id"] not in fixtures:
            continue
        file_path = fixtures_dir / fixture["file"]
        expected_pages = fixture["pages"]
        images: list[Image.Image] = []
        if file_path.suffix.lower() == ".pdf":
            import pymupdf

            with pymupdf.open(file_path) as document:
                for page in document:
                    pixmap = page.get_pixmap(dpi=150, alpha=False)
                    image = Image.frombytes(
                        "RGB", (pixmap.width, pixmap.height), pixmap.samples
                    )
                    images.append(image.convert("RGBA"))
        else:
            with Image.open(file_path) as source:
                # Mirror createImageBitmap(imageOrientation: "from-image") for
                # phone photos whose EXIF orientation is not 1.
                image = ImageOps.exif_transpose(source).convert("RGBA")
                images.append(image)
        if len(images) != len(expected_pages):
            raise ValueError(
                f"{fixture['id']}: expected {len(expected_pages)} page(s), loaded {len(images)}"
            )
        for index, (image, page_info) in enumerate(zip(images, expected_pages, strict=True)):
            pages.append(
                {
                    "id": fixture["id"],
                    "file": fixture["file"],
                    "kind": fixture["kind"],
                    "languages": fixture["languages"],
                    "page": index,
                    "image": image,
                    "transcript": page_info["transcript"],
                    "fields": page_info.get("fields", []),
                    "language": page_info.get("language", "mixed"),
                }
            )
    return pages


def run_config(
    name: str,
    config: dict[str, object],
    pages: list[dict],
    temp_dir: Path,
    runs: int,
) -> dict:
    raw_dir = temp_dir / "raw"
    raw_dir.mkdir(parents=True, exist_ok=True)
    jobs = []
    for page in pages:
        raw_path = raw_dir / f"{page['id']}_{page['page']}.rgba"
        if not raw_path.exists():
            raw_path.write_bytes(page["image"].tobytes())
        jobs.append(
            {
                "id": page["id"],
                "page": page["page"],
                "raw": str(raw_path),
                "width": page["image"].width,
                "height": page["image"].height,
            }
        )
    jobs_path = temp_dir / f"{name}-jobs.json"
    out_path = temp_dir / f"{name}-out.json"
    jobs_path.write_text(json.dumps(jobs), "utf8")
    started = time.perf_counter()
    completed = subprocess.run(
        [
            "node",
            str(RUNNER),
            str(jobs_path),
            str(config["lang"]),
            str(config["mode"]),
            str(runs),
            str(out_path),
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    elapsed = time.perf_counter() - started
    if completed.returncode != 0:
        sys.stderr.write(completed.stdout[-2000:])
        sys.stderr.write(completed.stderr[-4000:])
        raise RuntimeError(f"{name} failed with exit code {completed.returncode}")
    payload = json.loads(out_path.read_text("utf8"))
    results = {(row["id"], row["page"]): row for row in payload["results"]}

    rows = []
    for page in pages:
        result = results.get((page["id"], page["page"]))
        if result is None:
            raise RuntimeError(f"{name}: missing OCR result for {page['id']}#{page['page']}")
        ocr_text = result.get("text", "")
        lines = result.get("lines", [])
        fields = page["fields"]
        found = [field for field in fields if field_matches(field, ocr_text, lines)]
        rows.append(
            {
                "fixture": page["id"],
                "page": page["page"],
                "language": page["language"],
                "cer": round(character_error_rate(page["transcript"], ocr_text), 6),
                "wer": round(word_error_rate(page["transcript"], ocr_text), 6),
                "field_recall": (
                    round(len(found) / len(fields), 6) if fields else None
                ),
                "fields_found": len(found),
                "fields_total": len(fields),
                "ms": result.get("ms", 0),
                "steps": result.get("steps", []),
                "ocr_lines": len(lines),
            }
        )

    total_chars = sum(
        len(normalize_text(page["transcript"])) for page in pages
    ) or 1
    total_tokens = sum(len(tokenize(page["transcript"])) for page in pages) or 1
    field_rows = [row for row in rows if row["field_recall"] is not None]
    field_hits = sum(row["fields_found"] for row in field_rows)
    field_total = sum(row["fields_total"] for row in field_rows)
    latencies = sorted(row["ms"] for row in rows)
    summary = {
        "cer": round(
            sum(row["cer"] * len(normalize_text(page["transcript"])) for row, page in zip(rows, pages, strict=True))
            / total_chars,
            6,
        ),
        "wer": round(
            sum(row["wer"] * len(tokenize(page["transcript"])) for row, page in zip(rows, pages, strict=True))
            / total_tokens,
            6,
        ),
        "field_recall": round(field_hits / field_total, 6) if field_total else None,
        "fields_found": field_hits,
        "fields_total": field_total,
        "median_ms": latencies[len(latencies) // 2] if latencies else 0,
        "pages": len(rows),
        "wall_seconds": round(elapsed, 2),
    }
    return {
        **config,
        "rows": rows,
        "summary": summary,
    }


def print_table(configs: dict) -> None:
    for name, data in configs.items():
        summary = data["summary"]
        print(
            f"{name:30s} CER={summary['cer']:.3f} WER={summary['wer']:.3f} "
            f"field_recall={summary['field_recall']} median_ms={summary['median_ms']} "
            f"({summary['pages']} pages, {summary['wall_seconds']}s wall)"
        )
        by_fixture: dict[str, list[dict]] = defaultdict(list)
        for row in data["rows"]:
            by_fixture[row["fixture"]].append(row)
        for fixture, rows in by_fixture.items():
            cer = sum(row["cer"] for row in rows) / len(rows)
            wer = sum(row["wer"] for row in rows) / len(rows)
            recall = (
                sum(row["field_recall"] for row in rows if row["field_recall"] is not None)
                / max(1, sum(1 for row in rows if row["field_recall"] is not None))
            )
            steps = rows[0]["steps"] if rows else []
            print(
                f"  {fixture:20s} CER={cer:.3f} WER={wer:.3f} recall={recall:.2f} "
                f"ms={sum(row['ms'] for row in rows) // max(1, len(rows))}"
                + (f" steps={'; '.join(steps)}" if steps else "")
            )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--runs", type=int, default=1)
    parser.add_argument(
        "--configs",
        nargs="*",
        choices=sorted(CONFIGS),
        help="Optional subset of configurations to run.",
    )
    parser.add_argument(
        "--fixtures",
        nargs="*",
        help="Optional subset of fixture ids to run.",
    )
    args = parser.parse_args()

    pages = load_pages(args.manifest, args.fixtures)
    if not pages:
        raise SystemExit("No fixtures matched.")
    selected = args.configs or list(CONFIGS)
    with tempfile.TemporaryDirectory(prefix="kryptos-ocr-bench-") as directory:
        temp_dir = Path(directory)
        config_results = {
            name: run_config(name, CONFIGS[name], pages, temp_dir, args.runs)
            for name in selected
        }
    report = {
        "schema_version": SCHEMA_VERSION,
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "fixture_manifest": str(args.manifest.relative_to(ROOT)),
        "runs": args.runs,
        "configs": config_results,
    }
    args.output.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", "utf8")
    print_table(config_results)
    print(f"Wrote {args.output}")


if __name__ == "__main__":
    main()
