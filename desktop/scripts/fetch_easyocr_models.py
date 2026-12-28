"""Fetch the EasyOCR weights Kryptos Local uses for Arabic OCR.

EasyOCR downloads its detector (``craft_mlt_25k.pth``) and Arabic recognition
model (``arabic.pth``) on first use. Kryptos Local downloads everything up
front during onboarding instead, so this script materialises the same two
files under ``models/easyocr/model`` where ``make_manifest.py`` picks them up.
Set ``EASYOCR_MODULE_PATH`` to the bundle's ``easyocr`` directory at runtime.

Usage::

    python desktop/scripts/fetch_easyocr_models.py
    python desktop/scripts/fetch_easyocr_models.py --force
"""

from __future__ import annotations

import argparse
import sys
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DEST = ROOT / "models" / "easyocr" / "model"

# (download URL, expected file name inside the zip)
FILES = (
    (
        "https://github.com/JaidedAI/EasyOCR/releases/download/pre-v1.1.6/craft_mlt_25k.zip",
        "craft_mlt_25k.pth",
    ),
    (
        "https://github.com/JaidedAI/EasyOCR/releases/download/pre-v1.1.6/arabic.zip",
        "arabic.pth",
    ),
)


def fetch(url: str, filename: str, dest: Path, *, force: bool) -> Path:
    target = dest / filename
    if target.exists() and not force:
        print(f"  {filename}: already present ({target.stat().st_size:,} bytes)")
        return target
    dest.mkdir(parents=True, exist_ok=True)
    archive = dest / f"{filename}.zip.part"
    print(f"  downloading {filename} from {url}", file=sys.stderr)
    request = urllib.request.Request(url, headers={"User-Agent": "kryptos-desktop-build"})
    with urllib.request.urlopen(request, timeout=120) as response, archive.open("wb") as out:
        while chunk := response.read(1024 * 1024):
            out.write(chunk)
    try:
        with zipfile.ZipFile(archive) as bundle:
            member = next((n for n in bundle.namelist() if Path(n).name == filename), None)
            if member is None:
                raise RuntimeError(f"{filename} not found in {url}")
            with bundle.open(member) as src, target.open("wb") as out:
                while chunk := src.read(1024 * 1024):
                    out.write(chunk)
    finally:
        archive.unlink(missing_ok=True)
    print(f"  {filename}: {target.stat().st_size:,} bytes", file=sys.stderr)
    return target


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args(argv)
    for url, filename in FILES:
        fetch(url, filename, DEST, force=args.force)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
