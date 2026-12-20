"""Generate the synthetic sentinel fixtures used by privacy leak tests.

Everything in this folder is fake, reproducible test data (reserved example
domain, test card number, synthetic IBAN). Never put real PII here.

Run from the repository root:
    python tests/fixtures/sentinel/generate.py
"""

from __future__ import annotations

import json
from pathlib import Path

import pymupdf as fitz  # PyMuPDF
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
MANIFEST = json.loads((HERE / "manifest.json").read_text(encoding="utf-8"))
S = MANIFEST["sentinels"]

NOTE = f"""Synthetic document - NOT REAL DATA. Sentinel values for leak regression tests.
Client: {S['name']}
Address: {S['address']}
Email: {S['email']}
Phone: {S['phone']}
Date of birth: {S['date']}
IBAN: {S['iban']}
Card: {S['card']}
ICE: {S['ice']}
SSN: {S['ssn']}
Amount: {S['money']}
"""


def write_note() -> None:
    (HERE / "sentinel_note.txt").write_text(NOTE, encoding="utf-8")


def write_leaky_pdf() -> None:
    """A deliberately leaky PDF: hidden text under a black box, metadata,
    an annotation and an embedded attachment all carry sentinel values."""
    doc = fitz.open()
    page = doc.new_page(width=595, height=842)
    page.insert_text((50, 60), "Synthetic sentinel form - NOT REAL DATA", fontsize=14)
    lines = NOTE.strip().splitlines()[1:]
    for index, line in enumerate(lines):
        page.insert_text((50, 100 + index * 20), line, fontsize=11)

    # Hidden text layer under an opaque black rectangle (like a painted redaction
    # box that failed to remove the text beneath it).
    hidden = f"Hidden payload {S['name']} {S['email']} {S['card']} {S['iban']}"
    page.insert_text(
        (50, 380),
        hidden,
        fontsize=10,
        render_mode=3,  # invisible text (still extractable)
    )
    page.draw_rect(fitz.Rect(45, 365, 550, 392), color=(0, 0, 0), fill=(0, 0, 0))

    # Annotation carrying sentinel data.
    page.add_text_annot((50, 420), f"Annotation: {S['email']} / {S['phone']}")

    # Embedded attachment carrying sentinel data.
    doc.embfile_add(
        "sentinel-attachment.txt",
        NOTE.encode("utf-8"),
        filename="sentinel-attachment.txt",
        desc="synthetic sentinel attachment",
    )

    doc.set_metadata(
        {
            "title": f"Title {S['name']}",
            "author": S['name'],
            "subject": f"Subject {S['email']}",
            "keywords": f"{S['card']}, {S['iban']}",
            "creator": f"Creator {S['phone']}",
            "producer": f"Producer {S['ice']}",
            "creationDate": "D:20260101000000Z",
            "modDate": "D:20260101000000Z",
        }
    )
    doc.save(HERE / "sentinel_leaky.pdf", garbage=0, deflate=False, no_new_id=True)
    doc.close()


def write_scan_jpg() -> None:
    """A synthetic scan image whose EXIF metadata also carries sentinels."""
    image = Image.new("RGB", (900, 420), "white")
    draw = ImageDraw.Draw(image)
    try:
        font = ImageFont.load_default(size=18)
    except TypeError:  # older Pillow
        font = ImageFont.load_default()
    for index, line in enumerate(NOTE.strip().splitlines()):
        draw.text((24, 24 + index * 32), line, fill="black", font=font)
    exif = Image.Exif()
    exif[0x010E] = f"Description {S['name']} {S['email']}"  # ImageDescription
    exif[0x013B] = f"Artist {S['phone']} {S['address']}"  # Artist
    exif[0x8298] = f"Copyright {S['iban']}"  # Copyright
    exif[0x0110] = f"Model {S['card']}"  # Model
    image.save(HERE / "sentinel_scan.jpg", format="JPEG", quality=88, exif=exif)


def write_blank_jpeg() -> None:
    """Neutral raster used by PDF assembly tests (no EXIF, no sentinels)."""
    image = Image.new("RGB", (16, 16), "white")
    image.save(HERE / "blank_page.jpg", format="JPEG", quality=80)


def main() -> None:
    write_note()
    write_leaky_pdf()
    write_scan_jpg()
    write_blank_jpeg()
    for name in MANIFEST["fixtures"]:
        path = HERE / name
        assert path.exists() and path.stat().st_size > 0, f"missing fixture {name}"


if __name__ == "__main__":
    main()
