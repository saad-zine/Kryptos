"""OCR benchmark: the app's current Tesseract.js engine vs RapidOCR (PP-OCRv6).

Two fixtures:

* `tests/fixtures/cv-richard-sanchez.jpg` - a designed two-column CV with a
  photo, icons and 8 px body text. This is the case Tesseract fails on.
* `nemo_test_maroc.pdf` page 1 - French/Darija text page, rendered at 150 DPI.
  The PDF has a text layer, so it is a clean accuracy test rather than a scan.

Metrics per engine and fixture:

* `cer` - character error rate on the best-matching OCR line for each ground
  truth line. Best-match keeps column ordering from dominating the score.
* `field_recall` - how many ground-truth PII values survive OCR intact (exact
  substring or >= 0.85 line similarity). This is what redaction depends on.
* `ms` - median wall time after a warm-up.

Run:  uv pip install "rapidocr[rtl]" onnxruntime pymupdf
      python -m training.ocr_bench              # RapidOCR + Tesseract.js
      python -m training.ocr_bench --rapid-only
"""

from __future__ import annotations

import argparse
import json
import re
import statistics
import subprocess
import tempfile
import time
import unicodedata
from difflib import SequenceMatcher
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests" / "fixtures"
CV = FIXTURES / "cv-richard-sanchez.jpg"
CV_GT = FIXTURES / "cv-richard-sanchez.gt.json"
MAROC = ROOT / "nemo_test_maroc.pdf"
TESSERACT = ROOT / "training" / "ocr_tesseract.cjs"
OUT = ROOT / "training" / "ocr_bench.json"
TMP = Path(tempfile.gettempdir()) / "nemo-ocr-bench"


def normalise(text: str) -> str:
    """Case-, accent- and punctuation-insensitive form used by both metrics."""
    text = unicodedata.normalize("NFKD", text)
    text = "".join(char for char in text if not unicodedata.combining(char))
    text = text.replace("\u2019", "'").replace("\u201c", '"').replace("\u201d", '"')
    text = re.sub(r"[^0-9a-zA-Z@.,+:/'\- ]+", " ", text)
    return re.sub(r"\s+", " ", text).strip().lower()


def levenshtein(reference: str, hypothesis: str) -> int:
    if len(reference) < len(hypothesis):
        reference, hypothesis = hypothesis, reference
    previous = list(range(len(hypothesis) + 1))
    for row, ref_char in enumerate(reference, 1):
        current = [row]
        for column, hyp_char in enumerate(hypothesis, 1):
            current.append(
                min(
                    previous[column] + 1,
                    current[column - 1] + 1,
                    previous[column - 1] + (ref_char != hyp_char),
                )
            )
        previous = current
    return previous[-1]


def cer(reference: str, hypothesis: str) -> float:
    ref = normalise(reference)
    hyp = normalise(hypothesis)
    if not ref:
        return 0.0
    return levenshtein(ref, hyp) / len(ref)


def best_line(reference: str, lines: list[str]) -> tuple[str, float]:
    """The OCR line most similar to `reference` and its similarity ratio."""
    ref = normalise(reference)
    best, best_ratio = "", 0.0
    for line in lines:
        ratio = SequenceMatcher(None, ref, normalise(line)).ratio()
        if ratio > best_ratio:
            best, best_ratio = line, ratio
    return best, best_ratio


def line_cer(gt_lines: list[str], ocr_lines: list[str]) -> tuple[float, list[dict]]:
    total_weight = 0
    total_errors = 0.0
    details = []
    for reference in gt_lines:
        match, ratio = best_line(reference, ocr_lines)
        weight = len(normalise(reference)) or 1
        error = cer(reference, match) if match else 1.0
        total_errors += error * weight
        total_weight += weight
        details.append(
            {"gt": reference, "match": match, "ratio": round(ratio, 3), "cer": round(error, 3)}
        )
    return total_errors / total_weight, details


def field_recall(fields: list[dict], ocr_lines: list[str]) -> tuple[float, list[dict]]:
    haystack = normalise(" ".join(ocr_lines))
    details = []
    for field in fields:
        needle = normalise(field["text"])
        match, ratio = best_line(field["text"], ocr_lines)
        found = needle in haystack or ratio >= 0.85
        details.append(
            {
                "label": field["label"],
                "text": field["text"],
                "found": found,
                "match": match,
                "ratio": round(ratio, 3),
            }
        )
    hits = sum(1 for row in details if row["found"])
    return hits / len(fields) if fields else 1.0, details


def fixtures() -> list[dict]:
    rows = [
        {
            "name": "cv-richard-sanchez",
            "image": CV,
            "fields": json.loads(CV_GT.read_text("utf8"))["fields"],
            "lines": json.loads(CV_GT.read_text("utf8"))["lines"],
        }
    ]
    if MAROC.exists():
        import pymupdf

        TMP.mkdir(parents=True, exist_ok=True)
        image = TMP / "maroc-page1.png"
        document = pymupdf.open(MAROC)
        document[0].get_pixmap(dpi=150).save(image)
        document.close()
        text = pymupdf.open(MAROC)[0].get_text()
        rows.append(
            {
                "name": "nemo_test_maroc-p1",
                "image": image,
                "fields": [],
                "lines": [line.strip() for line in text.splitlines() if line.strip()],
            }
        )
    return rows


def upscale_for_ocr(image: Path, target: int = 1400) -> Path:
    """Small screenshots lose 8 px body text. Upscale them before detection."""
    from PIL import Image

    source = Image.open(image)
    long_side = max(source.size)
    if long_side >= target:
        return image
    factor = target / long_side
    resized = source.resize(
        (round(source.width * factor), round(source.height * factor)), Image.LANCZOS
    )
    TMP.mkdir(parents=True, exist_ok=True)
    output = TMP / f"{image.stem}-x{factor:.1f}.png"
    resized.save(output)
    return output


def run_rapidocr(image: Path, runs: int) -> dict:
    import logging

    from rapidocr import RapidOCR

    # RapidOCR configures a chatty INFO logger at import time.
    logging.getLogger("RapidOCR").disabled = True
    engine = RapidOCR()
    timings = []
    result = None
    for index in range(runs + 1):
        started = time.perf_counter()
        result = engine(str(image))
        if index > 0:
            timings.append((time.perf_counter() - started) * 1000)
    lines = [text for text in result.txts if text.strip()]
    return {"ms": round(statistics.median(timings), 1), "lines": lines, "scores": result.scores}


def run_tesseract(image: Path, runs: int) -> dict:
    completed = subprocess.run(
        ["node", str(TESSERACT), str(image), "eng", str(runs)],
        capture_output=True,
        text=True,
        check=True,
        cwd=ROOT,
    )
    payload = json.loads(completed.stdout)
    return {"ms": round(statistics.median(payload["runs"]), 1), "lines": payload["lines"]}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--rapid-only", action="store_true")
    args = parser.parse_args()

    engines: dict[str, tuple] = {"rapidocr": (run_rapidocr, False)}
    if not args.rapid_only:
        engines["tesseract"] = (run_tesseract, False)
    engines["rapidocr-upscaled"] = (run_rapidocr, True)

    report: dict = {"runs": args.runs, "rows": []}
    for fixture in fixtures():
        for name, (run, upscale) in engines.items():
            image = upscale_for_ocr(fixture["image"]) if upscale else fixture["image"]
            if upscale and image == fixture["image"]:
                continue  # already large enough, same result as plain rapidocr
            try:
                output = run(image, args.runs)
            except (ImportError, FileNotFoundError, subprocess.CalledProcessError) as error:
                print(f"{name}: unavailable ({error})", flush=True)
                continue
            score, matches = line_cer(fixture["lines"], output["lines"])
            recall, fields = field_recall(fixture["fields"], output["lines"])
            row = {
                "fixture": fixture["name"],
                "engine": name,
                "ms": output["ms"],
                "ocr_lines": len(output["lines"]),
                "cer": round(score, 3),
                "field_recall": round(recall, 3),
                "fields_found": sum(1 for field in fields if field["found"]),
                "fields_total": len(fields),
                "matches": matches,
                "fields": fields,
            }
            report["rows"].append(row)
            print(
                f"{row['fixture']:24} {name:10} {row['ms']:8.1f} ms  "
                f"cer {row['cer']:.3f}  fields {row['fields_found']}/{row['fields_total']}",
                flush=True,
            )

    OUT.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf8")
    print(f"\nwrote {OUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
