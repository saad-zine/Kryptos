"""Build a Moroccan test PDF (synthetic PII) and its ground truth for checking the model."""

from __future__ import annotations

import json
import random
import sys
from pathlib import Path

from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer

from training.gen_moroccan import make_example

ROOT = Path(__file__).resolve().parent


def latin_only(example: dict) -> bool:
    return all(ord(c) < 256 for c in example["text"])


def build(out_pdf: Path, out_truth: Path, pages: int = 3, seed: int = 99991) -> None:
    rng = random.Random(seed)
    styles = getSampleStyleSheet()
    body = styles["BodyText"]
    heading = styles["Heading2"]

    flow = []
    truth = []
    for page in range(pages):
        flow.append(Paragraph(f"Dossier de test {page + 1} - documents anonymes", heading))
        flow.append(Spacer(1, 8))
        while True:
            ex = make_example(rng, min_parts=1, max_parts=2)
            if latin_only(ex) and len(ex["spans"]) > 0:
                break
        text = ex["text"]
        html = "<br/>".join(line.replace("&", "&amp;").replace("<", "&lt;") for line in text.split("\n"))
        flow.append(Paragraph(html, body))
        flow.append(Spacer(1, 14))
        truth.append({"page": page + 1, "text": text, "spans": ex["spans"]})

    doc = SimpleDocTemplate(str(out_pdf), pagesize=A4, title="Dossier de test Maroc", author="Nemo test")
    doc.build(flow)
    out_truth.write_text(json.dumps(truth, indent=2, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    pdf = Path(sys.argv[1]) if len(sys.argv) > 1 else Path.home() / "Downloads" / "nemo_test_maroc.pdf"
    build(pdf, ROOT / "pdf_ground_truth.json")
    print(pdf)
