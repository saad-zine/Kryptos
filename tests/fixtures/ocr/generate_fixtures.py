"""Generate deterministic synthetic OCR fixtures (no real PII).

Outputs PNG/JPEG/PDF files plus ``manifest.json`` in this directory. Latin and
Arabic text are shaped and rendered locally with PyMuPDF's HTML Story engine
using fonts already installed on the machine (no network access). The
fixtures cover clean documents, tables/forms, rotated pages, low-contrast and
noisy scans, an EXIF-oriented phone photo, a mixed French/Arabic page and a
two-page scanned PDF.

Usage::

    uv run python tests/fixtures/ocr/generate_fixtures.py

Optional overrides for non-Windows machines:
``OCR_BENCH_LATIN_FONT`` and ``OCR_BENCH_ARABIC_FONT``.
"""

from __future__ import annotations

import json
import os
import shutil
import tempfile
from pathlib import Path

import numpy as np
import pymupdf
from PIL import Image

ROOT = Path(__file__).resolve().parent
DPI = 150
CSS_TEMPLATE = """
@font-face {{ font-family: latin; src: url(latin.ttf); }}
@font-face {{ font-family: arabic; src: url(arabic.ttf); }}
body {{
  margin: 0;
  padding: 18pt;
  font-family: latin;
  font-size: 19pt;
  line-height: 1.55;
  color: #111111;
}}
.title {{ font-size: 24pt; font-weight: bold; margin-bottom: 10pt; }}
.ar {{ font-family: arabic; direction: rtl; text-align: right; font-size: 21pt; }}
.small {{ font-size: 16pt; }}
table {{ border-collapse: collapse; width: 100%; font-size: 17pt; }}
td, th {{ border: 1px solid #222222; padding: 6pt 8pt; text-align: left; }}
th {{ background-color: #e8e8e8; }}
"""

LATIN_FONT_CANDIDATES = (
    r"C:\Windows\Fonts\arial.ttf",
    r"C:\Windows\Fonts\segoeui.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/Library/Fonts/Arial.ttf",
)
ARABIC_FONT_CANDIDATES = (
    r"C:\Windows\Fonts\arabtype.ttf",
    r"C:\Windows\Fonts\tahoma.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/noto/NotoNaskhArabic-Regular.ttf",
    "/Library/Fonts/Arial.ttf",
)


def _find_font(env_name: str, candidates: tuple[str, ...]) -> Path:
    override = os.getenv(env_name)
    if override:
        path = Path(override)
        if not path.is_file():
            raise SystemExit(f"{env_name} does not point to a font file: {path}")
        return path
    for candidate in candidates:
        path = Path(candidate)
        if path.is_file():
            return path
    raise SystemExit(
        f"No font found for {env_name}; set it to a .ttf supporting the script."
    )


def _render_html(html: str, width: int, height: int, fonts: dict[str, Path]) -> Image.Image:
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as directory:
        tmp = Path(directory)
        font_dir = tmp / "fonts"
        font_dir.mkdir()
        shutil.copy(fonts["latin"], font_dir / "latin.ttf")
        shutil.copy(fonts["arabic"], font_dir / "arabic.ttf")
        archive = pymupdf.Archive(str(font_dir))
        css = CSS_TEMPLATE.format()
        story = pymupdf.Story(html, user_css=css, archive=archive)
        pdf_path = tmp / "page.pdf"
        writer = pymupdf.DocumentWriter(str(pdf_path))
        page_rect = pymupdf.Rect(0, 0, width, height)
        device = writer.begin_page(page_rect)
        story.place(page_rect)
        story.draw(device)
        writer.end_page()
        writer.close()

        with pymupdf.open(str(pdf_path)) as document:
            pixmap = document[0].get_pixmap(dpi=DPI, alpha=False)
            return Image.frombytes("RGB", (pixmap.width, pixmap.height), pixmap.samples)


def _html(lines: list[str], *, title: str | None = None) -> str:
    parts = ['<div style="padding: 18pt;">']
    if title:
        parts.append(f'<div class="title">{title}</div>')
    parts.extend(lines)
    parts.append("</div>")
    return "<html><body>" + "".join(parts) + "</body></html>"


def _line(text: str) -> str:
    return f"<div>{text}</div>"


def _arabic_line(text: str) -> str:
    return f'<div class="ar">{text}</div>'


def _table(headers: list[str], rows: list[list[str]]) -> str:
    head = "".join(f"<th>{cell}</th>" for cell in headers)
    body = "".join(
        "<tr>" + "".join(f"<td>{cell}</td>" for cell in row) + "</tr>" for row in rows
    )
    return f"<table><tr>{head}</tr>{body}</table>"


def _low_contrast(image: Image.Image, contrast: float = 0.38, background: int = 212) -> Image.Image:
    array = np.asarray(image.convert("RGB"), dtype=np.float32)
    # White maps to the paper background; dark ink is compressed towards it.
    reduced = background - (255.0 - array) * contrast
    return Image.fromarray(np.clip(reduced, 0, 255).astype(np.uint8), "RGB")


def _add_noise(image: Image.Image, seed: int, sigma: float = 11.0) -> Image.Image:
    rng = np.random.default_rng(seed)
    array = np.asarray(image.convert("RGB"), dtype=np.float32)
    noisy = array + rng.normal(0.0, sigma, array.shape)
    return Image.fromarray(np.clip(noisy, 0, 255).astype(np.uint8), "RGB")


def _save_jpeg_with_exif(
    image: Image.Image, path: Path, *, orientation: int, quality: int = 78
) -> None:
    exif = Image.Exif()
    exif[274] = orientation
    image.save(path, format="JPEG", quality=quality, exif=exif, optimize=True)


def _write_scanned_pdf(pages: list[Path], path: Path) -> None:
    document = pymupdf.open()
    for page_path in pages:
        with Image.open(page_path) as image:
            width_pt = image.width * 72.0 / DPI
            height_pt = image.height * 72.0 / DPI
        page = document.new_page(width=width_pt, height=height_pt)
        page.insert_image(page.rect, filename=str(page_path))
    document.save(str(path))
    document.close()


def generate() -> dict:
    fonts = {
        "latin": _find_font("OCR_BENCH_LATIN_FONT", LATIN_FONT_CANDIDATES),
        "arabic": _find_font("OCR_BENCH_ARABIC_FONT", ARABIC_FONT_CANDIDATES),
    }
    fixtures: list[dict] = []

    # 1. English synthetic invoice with identifiers/fields to recall.
    en_lines = [
        "Invoice number: INV-2026-0042",
        "Customer: Alice Martin",
        "Email: alice.martin@example.test",
        "Date: 14 February 2026",
        "Total: 128.50 EUR",
    ]
    en_image = _render_html(
        _html([_line(line) for line in en_lines], title="INVOICE"), 480, 260, fonts
    )
    en_image.save(ROOT / "en_invoice.png")
    fixtures.append(
        {
            "id": "en_invoice",
            "file": "en_invoice.png",
            "kind": "clean-digital",
            "languages": ["en"],
            "pages": [
                {
                    "language": "en",
                    "transcript": "\n".join(en_lines),
                    "fields": [
                        "INV-2026-0042",
                        "Alice Martin",
                        "alice.martin@example.test",
                        "128.50 EUR",
                    ],
                }
            ],
        }
    )

    # 2. French letter with accents and a second line block.
    fr_lines = [
        "Madame Célia Naudin",
        "12 rue de l'Église",
        "75005 Paris",
        "Merci de régler avant le 31 janvier 2027.",
    ]
    fr_image = _render_html(
        _html([_line(line) for line in fr_lines], title="Lettre de relance"), 480, 260, fonts
    )
    # Normalisation: strip tags from HTML for the transcript.
    fr_image.save(ROOT / "fr_lettre.png")
    fixtures.append(
        {
            "id": "fr_lettre",
            "file": "fr_lettre.png",
            "kind": "clean-digital",
            "languages": ["fr"],
            "pages": [
                {
                    "language": "fr",
                    "transcript": "\n".join(["Lettre de relance", *fr_lines]),
                    "fields": [
                        "Célia Naudin",
                        "12 rue de l'Église",
                        "75005 Paris",
                        "31 janvier 2027",
                    ],
                }
            ],
        }
    )

    # 3. Arabic identity-style card with right-to-left lines.
    ar_lines = [
        "المملكة المغربية",
        "البطاقة الوطنية للتعريف",
        "الاسم: أحمد بن علي",
        "رقم البطاقة: AB123456",
    ]
    ar_html = _html([_arabic_line(line) for line in ar_lines])
    ar_image = _render_html(ar_html, 480, 250, fonts)
    ar_image.save(ROOT / "ar_identity.png")
    fixtures.append(
        {
            "id": "ar_identity",
            "file": "ar_identity.png",
            "kind": "clean-digital-rtl",
            "languages": ["ar"],
            "pages": [
                {
                    "language": "ar",
                    "transcript": "\n".join(ar_lines),
                    "fields": ["المملكة المغربية", "أحمد بن علي", "AB123456"],
                }
            ],
        }
    )

    # 4. Mixed French/Arabic document.
    mixed_image = _render_html(
        _html(
            [
                _line("Dossier: أحمد Benali"),
                _arabic_line("العنوان: شارع محمد الخامس"),
                _line("Téléphone: 06 12 34 56 78"),
                _line("Ville: Casablanca"),
            ],
            title="Fiche client",
        ),
        480,
        250,
        fonts,
    )
    mixed_image.save(ROOT / "mixed_fr_ar.png")
    fixtures.append(
        {
            "id": "mixed_fr_ar",
            "file": "mixed_fr_ar.png",
            "kind": "mixed-script",
            "languages": ["fr", "ar"],
            "pages": [
                {
                    "language": "mixed",
                    "transcript": "\n".join(
                        [
                            "Fiche client",
                            "Dossier: أحمد Benali",
                            "العنوان: شارع محمد الخامس",
                            "Téléphone: 06 12 34 56 78",
                            "Ville: Casablanca",
                        ]
                    ),
                    "fields": [
                        "أحمد Benali",
                        "شارع محمد الخامس",
                        "06 12 34 56 78",
                    ],
                }
            ],
        }
    )

    # 5. Rotated page (4 degrees counter-clockwise): tests deskew.
    rotated_base = _render_html(
        _html(
            [
                _line("Contrat de location"),
                _line("Bailleur: Nabil Tazi"),
                _line("Locataire: Leila Mansouri"),
                _line("Ville: Casablanca"),
                _line("Date: 05 mars 2027"),
            ],
            title="Contrat",
        ),
        480,
        250,
        fonts,
    ).rotate(4.0, resample=Image.Resampling.BICUBIC, expand=True, fillcolor=(255, 255, 255))
    rotated_base.save(ROOT / "rotated_fr.png")
    fixtures.append(
        {
            "id": "rotated_fr",
            "file": "rotated_fr.png",
            "kind": "rotated-4deg",
            "languages": ["fr"],
            "pages": [
                {
                    "language": "fr",
                    "transcript": "\n".join(
                        [
                            "Contrat",
                            "Contrat de location",
                            "Bailleur: Nabil Tazi",
                            "Locataire: Leila Mansouri",
                            "Ville: Casablanca",
                            "Date: 05 mars 2027",
                        ]
                    ),
                    "fields": ["Nabil Tazi", "Leila Mansouri", "05 mars 2027"],
                }
            ],
        }
    )

    # 6. Low-contrast English receipt: tests conditional enhancement.
    low_lines = [
        "Payment receipt",
        "Order 4821",
        "Customer: John Carter",
        "Total: 64.90 USD",
    ]
    low_clean = _render_html(_html([_line(line) for line in low_lines]), 480, 210, fonts)
    low_image = _low_contrast(low_clean)
    low_image.save(ROOT / "low_contrast_en.png")
    fixtures.append(
        {
            "id": "low_contrast_en",
            "file": "low_contrast_en.png",
            "kind": "low-contrast",
            "languages": ["en"],
            "pages": [
                {
                    "language": "en",
                    "transcript": "\n".join(low_lines),
                    "fields": ["Payment receipt", "4821", "John Carter", "64.90 USD"],
                }
            ],
        }
    )

    # 7. Noisy low-contrast scan: tests median denoise + contrast.
    noisy_lines = [
        "Delivery note",
        "Reference DN-2026-17",
        "Recipient: Sofia Bennett",
        "City: Rabat, Morocco",
    ]
    noisy_clean = _render_html(_html([_line(line) for line in noisy_lines]), 480, 210, fonts)
    noisy_image = _add_noise(_low_contrast(noisy_clean, contrast=0.45, background=214), seed=42)
    noisy_image.save(ROOT / "noisy_scan_en.png")
    fixtures.append(
        {
            "id": "noisy_scan_en",
            "file": "noisy_scan_en.png",
            "kind": "noisy-low-contrast-scan",
            "languages": ["en"],
            "pages": [
                {
                    "language": "en",
                    "transcript": "\n".join(noisy_lines),
                    "fields": ["DN-2026-17", "Sofia Bennett", "Rabat", "Morocco"],
                }
            ],
        }
    )

    # 8. Phone photo with EXIF orientation 6 (stored pixels rotated 90° CCW).
    photo_lines = [
        "Attestation de résidence",
        "Titulaire: Sara El Amrani",
        "Adresse: 8 avenue Hassan II",
        "Ville: Tanger",
    ]
    photo_upright = _render_html(
        _html([_line(line) for line in photo_lines], title="Royaume du Maroc"), 480, 230, fonts
    )
    photo_upright = photo_upright.resize(
        (int(photo_upright.width * 0.85), int(photo_upright.height * 0.85)),
        Image.Resampling.LANCZOS,
    )
    stored = photo_upright.rotate(90, resample=Image.Resampling.BICUBIC, expand=True)
    _save_jpeg_with_exif(stored, ROOT / "photo_exif_fr.jpg", orientation=6)
    fixtures.append(
        {
            "id": "photo_exif_fr",
            "file": "photo_exif_fr.jpg",
            "kind": "phone-photo-exif-orientation-6",
            "languages": ["fr"],
            "pages": [
                {
                    "language": "fr",
                    "transcript": "\n".join(
                        [
                            "Royaume du Maroc",
                            "Attestation de résidence",
                            "Titulaire: Sara El Amrani",
                            "Adresse: 8 avenue Hassan II",
                            "Ville: Tanger",
                        ]
                    ),
                    "fields": ["Sara El Amrani", "8 avenue Hassan II", "Tanger"],
                }
            ],
        }
    )

    # 9. Form/table (French).
    form_html = _html(
        [
            _table(
                ["Nom", "Prénom", "Ville"],
                [
                    ["Benali", "Yasmine", "Fès"],
                    ["Idrissi", "Karim", "Salé"],
                ],
            )
        ],
        title="Formulaire de contact",
    )
    form_image = _render_html(form_html, 480, 240, fonts)
    form_image.save(ROOT / "form_table_fr.png")
    fixtures.append(
        {
            "id": "form_table_fr",
            "file": "form_table_fr.png",
            "kind": "table-form",
            "languages": ["fr"],
            "pages": [
                {
                    "language": "fr",
                    "transcript": "\n".join(
                        [
                            "Formulaire de contact",
                            "Nom Prénom Ville",
                            "Benali Yasmine Fès",
                            "Idrissi Karim Salé",
                        ]
                    ),
                    "fields": ["Formulaire de contact", "Yasmine", "Fès", "Idrissi"],
                }
            ],
        }
    )

    # 10. Two-page scanned PDF (French page then Arabic page): tests page order.
    pdf_page_fr = _render_html(
        _html(
            [
                _line("Client: Omar Idrissi"),
                _line("Montant: 245,00 MAD"),
                _line("Échéance: 30 avril 2027"),
            ],
            title="Facture n° FA-2026-009",
        ),
        480,
        210,
        fonts,
    )
    pdf_page_ar = _render_html(
        _html(
            [
                _arabic_line("المستأجر: عمر إدريسي"),
                _arabic_line("الدار البيضاء"),
                _arabic_line("المبلغ: 245,00 درهم"),
            ],
            title="عقد الإيجار",
        ),
        480,
        210,
        fonts,
    )
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as directory:
        tmp = Path(directory)
        page_one = tmp / "page1.png"
        page_two = tmp / "page2.png"
        pdf_page_fr.save(page_one)
        pdf_page_ar.save(page_two)
        _write_scanned_pdf([page_one, page_two], ROOT / "multi_page_fr_ar.pdf")
    fixtures.append(
        {
            "id": "multi_page_fr_ar",
            "file": "multi_page_fr_ar.pdf",
            "kind": "multi-page-scanned-pdf",
            "languages": ["fr", "ar"],
            "pages": [
                {
                    "language": "fr",
                    "transcript": "\n".join(
                        [
                            "Facture n° FA-2026-009",
                            "Client: Omar Idrissi",
                            "Montant: 245,00 MAD",
                            "Échéance: 30 avril 2027",
                        ]
                    ),
                    "fields": ["FA-2026-009", "Omar Idrissi", "245,00 MAD"],
                },
                {
                    "language": "ar",
                    "transcript": "\n".join(
                        [
                            "عقد الإيجار",
                            "المستأجر: عمر إدريسي",
                            "الدار البيضاء",
                            "المبلغ: 245,00 درهم",
                        ]
                    ),
                    "fields": ["عمر إدريسي", "الدار البيضاء", "245,00"],
                },
            ],
        }
    )

    manifest = {
        "schema_version": 1,
        "description": (
            "Synthetic OCR fixtures with fictional identities; no real PII. "
            "Regenerate with tests/fixtures/ocr/generate_fixtures.py."
        ),
        "fixtures": fixtures,
    }
    (ROOT / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return manifest


if __name__ == "__main__":
    output = generate()
    print(f"Generated {len(output['fixtures'])} fixtures in {ROOT}")  # noqa: T201
