"""Timeboxed #100 spike: can a digital PDF keep non-PII text selectable while
truly removing sentinel PII?

This script is intentionally NOT imported by the web app or the Python service.
It uses PyMuPDF only as a local prototyping engine (AGPL-3.0 / commercial;
evaluate before any adoption). Run from the repository root:

    python training/spike_text_pdf.py

It writes generated PDFs to training/spike_text_out/ (gitignored) and a
machine-readable summary to training/spike_text_pdf.json.
"""

from __future__ import annotations

import json
import time
from pathlib import Path

import pymupdf
from pypdf import PdfReader

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests" / "fixtures" / "sentinel"
OUT_DIR = ROOT / "training" / "spike_text_out"
REPORT = ROOT / "training" / "spike_text_pdf.json"

MANIFEST = json.loads((FIXTURES / "manifest.json").read_text(encoding="utf-8"))
SENTINELS: dict[str, str] = MANIFEST["sentinels"]
NOTE = (FIXTURES / "sentinel_note.txt").read_text(encoding="utf-8")

PAGE_W, PAGE_H = 595, 842
FONT_SIZE = 11
PIXEL_SCALE = 2  # ~144 DPI baseline, same as web export default
JPEG_QUALITY = 80

# (text, is_pii, kind) laid out top-to-bottom. Non-PII strings stay selectable.
LINES: list[list[tuple[str, bool, str]]] = [
    [("Invoice summary - October", False, "")],
    [("Services de conseil et livraison", False, "")],
    [("Client: ", False, ""), (SENTINELS["name"], True, "PERSON")],
    [("Email: ", False, ""), (SENTINELS["email"], True, "EMAIL")],
    [("Phone: ", False, ""), (SENTINELS["phone"], True, "PHONE")],
    [("IBAN: ", False, ""), (SENTINELS["iban"], True, "IBAN")],
    [("Card: ", False, ""), (SENTINELS["card"], True, "CARD")],
    [("Amount: ", False, ""), (SENTINELS["money"], True, "MONEY")],
    [("Project notes: planning and delivery schedule", False, "")],
]

NON_PII_NEEDLES = [
    "Invoice summary - October",
    "Services de conseil et livraison",
    "Project notes: planning and delivery schedule",
]


def text_width(text: str, fontsize: float = FONT_SIZE) -> float:
    return pymupdf.get_text_length(text, fontname="helv", fontsize=fontsize)


def build_source() -> tuple[pymupdf.Document, list[dict]]:
    """Create a synthetic mixed page with visible + hidden PII and dirty metadata."""
    doc = pymupdf.open()
    page = doc.new_page(width=PAGE_W, height=PAGE_H)
    spans: list[dict] = []
    counts: dict[str, int] = {}
    y = 80.0
    for line in LINES:
        x = 50.0
        for text, is_pii, kind in line:
            page.insert_text((x, y), text, fontname="helv", fontsize=FONT_SIZE)
            width = text_width(text)
            rect = pymupdf.Rect(x - 1, y - FONT_SIZE, x + width + 1, y + 4)
            token = ""
            if is_pii:
                counts[kind] = counts.get(kind, 0) + 1
                token = f"[[{kind}_{counts[kind]}]]"
            spans.append(
                {
                    "text": text,
                    "is_pii": is_pii,
                    "kind": kind,
                    "token": token,
                    "x": x,
                    "y": y,
                    "rect": pymupdf.Rect(rect),
                    "non_pii_text": "" if is_pii else text,
                }
            )
            x += width
        y += 24

    # Hidden text under an opaque black rectangle (leaky-PDF pattern).
    page.insert_text((50, 700), NOTE.splitlines()[0], fontname="helv", fontsize=10)
    hidden = f"Hidden payload: {SENTINELS['email']} {SENTINELS['card']}"
    page.insert_text((50, 720), hidden, fontname="helv", fontsize=10, render_mode=3)
    page.draw_rect(pymupdf.Rect(45, 708, 420, 726), color=(0, 0, 0), fill=(0, 0, 0))

    page.add_text_annot((50, 760), f"Annotation {SENTINELS['email']} {SENTINELS['phone']}")
    doc.embfile_add(
        "sentinel-attachment.txt",
        NOTE.encode("utf-8"),
        filename="sentinel-attachment.txt",
        desc="synthetic spike attachment",
    )
    doc.set_metadata(
        {
            "title": f"Title {SENTINELS['name']}",
            "author": SENTINELS["name"],
            "subject": f"Subject {SENTINELS['email']}",
            "keywords": f"{SENTINELS['card']}, {SENTINELS['iban']}",
            "creator": f"Creator {SENTINELS['phone']}",
            "producer": f"Producer {SENTINELS['ice']}",
        }
    )
    return doc, spans


def scrub_metadata(doc: pymupdf.Document) -> None:
    doc.set_metadata(
        {
            "title": "",
            "author": "",
            "subject": "",
            "keywords": "",
            "creator": "Kryptos spike",
            "producer": "Kryptos spike",
        }
    )


def draw_cover(page: pymupdf.Page, span: dict) -> None:
    rect = pymupdf.Rect(span["rect"])
    rect.x0 -= 1
    rect.y0 -= 1
    rect.x1 += 1
    rect.y1 += 1
    page.draw_rect(rect, color=(0.059, 0.09, 0.165), fill=(0.059, 0.09, 0.165))
    if span["token"]:
        page.insert_text(
            (rect.x0 + 2, rect.y1 - 3),
            span["token"],
            fontname="helv",
            fontsize=6.5,
            color=(1, 1, 1),
        )


def redacted_pixmap(source: pymupdf.Document, spans: list[dict]) -> pymupdf.Pixmap:
    scratch = pymupdf.open()
    scratch.insert_pdf(source)
    page = scratch[0]
    for span in spans:
        if span["is_pii"]:
            draw_cover(page, span)
    pix = page.get_pixmap(matrix=pymupdf.Matrix(PIXEL_SCALE, PIXEL_SCALE), alpha=False)
    scratch.close()
    return pix


def clean_doc() -> pymupdf.Document:
    doc = pymupdf.open()
    doc.new_page(width=PAGE_W, height=PAGE_H)
    scrub_metadata(doc)
    return doc


def build_raster_only(source: pymupdf.Document, spans: list[dict]) -> pymupdf.Document:
    jpeg = redacted_pixmap(source, spans).tobytes("jpeg", jpg_quality=JPEG_QUALITY)
    doc = clean_doc()
    doc[0].insert_image(doc[0].rect, stream=jpeg)
    scrub_metadata(doc)
    return doc


def build_hybrid(source: pymupdf.Document, spans: list[dict]) -> pymupdf.Document:
    jpeg = redacted_pixmap(source, spans).tobytes("jpeg", jpg_quality=JPEG_QUALITY)
    doc = clean_doc()
    page = doc[0]
    page.insert_image(page.rect, stream=jpeg)
    # Invisible OCR-like text layer, but only for non-PII spans. PII spans are
    # burned into the raster background and never written to the text layer.
    for span in spans:
        if span["is_pii"] or not span["text"]:
            continue
        page.insert_text(
            (span["x"], span["y"]),
            span["text"],
            fontname="helv",
            fontsize=FONT_SIZE,
            render_mode=3,
        )
    scrub_metadata(doc)
    return doc


def build_native_rebuild(source: pymupdf.Document, spans: list[dict]) -> pymupdf.Document:
    doc = clean_doc()
    page = doc[0]
    for span in spans:
        if span["is_pii"]:
            draw_cover(page, span)
        elif span["text"]:
            page.insert_text(
                (span["x"], span["y"]),
                span["text"],
                fontname="helv",
                fontsize=FONT_SIZE,
            )
    scrub_metadata(doc)
    return doc


def inspect_pdf(path: Path) -> dict:
    raw = path.read_bytes()
    doc = pymupdf.open(path)
    extracted = "\n".join(page.get_text() for page in doc)
    search_hits = sum(
        len(page.search_for(value)) for page in doc for value in SENTINELS.values()
    )
    annotation_text = " ".join(
        str((annot.info or {}).get("content") or "")
        for page in doc
        for annot in (page.annots() or [])
    )
    attachment_bytes = b"".join(
        doc.embfile_get(name) for name in doc.embfile_names()
    )
    attachment_text = attachment_bytes.decode("utf-8", errors="ignore")
    reader = PdfReader(str(path))
    pypdf_text = "\n".join(page.extract_text() or "" for page in reader.pages)
    raw_text = raw.decode("latin1", errors="ignore")
    leaks_raw = [key for key, value in SENTINELS.items() if value in raw_text]
    leaks_extracted = [key for key, value in SENTINELS.items() if value in extracted]
    leaks_pypdf = [key for key, value in SENTINELS.items() if value in pypdf_text]
    leaks_annotations = [
        key for key, value in SENTINELS.items() if value in annotation_text
    ]
    leaks_attachments = [
        key for key, value in SENTINELS.items() if value in attachment_text
    ]
    metadata = doc.metadata or {}
    metadata_leaks = [
        key
        for key, value in SENTINELS.items()
        if any(value in str(field) for field in metadata.values())
    ]
    annotations = sum(len(list(page.annots() or [])) for page in doc)
    attachments = list(doc.embfile_names())
    non_pii_in_text = [needle for needle in NON_PII_NEEDLES if needle in extracted]
    non_pii_in_pypdf = [needle for needle in NON_PII_NEEDLES if needle in pypdf_text]
    result = {
        "file": path.name,
        "size_bytes": len(raw),
        "pages": doc.page_count,
        "extracted_chars": len(extracted),
        "selectable_non_pii": len(non_pii_in_text),
        "selectable_non_pii_expected": len(NON_PII_NEEDLES),
        "pypdf_non_pii": len(non_pii_in_pypdf),
        "sentinel_extractable": bool(
            leaks_extracted
            or leaks_pypdf
            or search_hits > 0
            or leaks_raw
            or leaks_annotations
            or leaks_attachments
            or metadata_leaks
        ),
        "leaks": {
            "raw_bytes": leaks_raw,
            "pymupdf_text": leaks_extracted,
            "pypdf_text": leaks_pypdf,
            "search_hits": search_hits,
            "annotations": leaks_annotations,
            "attachments": leaks_attachments,
            "metadata": metadata_leaks,
        },
        "annotations": annotations,
        "attachments": attachments,
        "metadata": {key: value for key, value in metadata.items() if value},
    }
    doc.close()
    return result


def save(doc: pymupdf.Document, name: str) -> tuple[Path, float]:
    started = time.perf_counter()
    path = OUT_DIR / name
    doc.save(path, garbage=4, deflate=True)
    elapsed = (time.perf_counter() - started) * 1000
    return path, elapsed


def build_and_save(
    source: pymupdf.Document,
    spans: list[dict],
    name: str,
    builder,
) -> tuple[Path, float, float]:
    started = time.perf_counter()
    doc = builder(source, spans)
    build_ms = (time.perf_counter() - started) * 1000
    path, save_ms = save(doc, f"{name}.pdf")
    doc.close()
    return path, build_ms, save_ms


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    source, spans = build_source()
    report: dict = {
        "spike": "text-preserving PDF (#100)",
        "engine": f"PyMuPDF {pymupdf.VersionBind} (spike only; AGPL-3.0 or commercial)",
        "page": {
            "width_pt": PAGE_W,
            "height_pt": PAGE_H,
            "raster_scale": PIXEL_SCALE,
            "jpeg_quality": JPEG_QUALITY,
        },
        "variants": {},
    }

    source_path, source_save_ms = save(source, "source_leaky.pdf")
    source_info = inspect_pdf(source_path)
    source_info["save_ms"] = round(source_save_ms, 2)
    source_info["build_ms"] = None
    report["variants"]["source_leaky"] = source_info

    builders = [
        ("raster_image_only", build_raster_only),
        ("hybrid_raster_plus_invisible_text", build_hybrid),
        ("native_text_rebuild", build_native_rebuild),
    ]
    for name, builder in builders:
        path, build_ms, save_ms = build_and_save(source, spans, name, builder)
        info = inspect_pdf(path)
        info["build_ms"] = round(build_ms, 2)
        info["save_ms"] = round(save_ms, 2)
        report["variants"][name] = info

    report["verdict"] = {
        "raster_non_pii_selectable": report["variants"]["raster_image_only"][
            "selectable_non_pii"
        ]
        > 0,
        "hybrid_non_pii_selectable": report["variants"][
            "hybrid_raster_plus_invisible_text"
        ]["selectable_non_pii"]
        == len(NON_PII_NEEDLES),
        "native_non_pii_selectable": report["variants"]["native_text_rebuild"][
            "selectable_non_pii"
        ]
        == len(NON_PII_NEEDLES),
        "hybrid_sentinel_extractable": report["variants"][
            "hybrid_raster_plus_invisible_text"
        ]["sentinel_extractable"],
        "native_sentinel_extractable": report["variants"]["native_text_rebuild"][
            "sentinel_extractable"
        ],
        "raster_sentinel_extractable": report["variants"]["raster_image_only"][
            "sentinel_extractable"
        ],
    }
    REPORT.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    source.close()


if __name__ == "__main__":
    main()
