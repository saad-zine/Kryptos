"""Build desktop/model-manifest.json for the Kryptos Local first-run download.

The desktop app embeds this manifest at compile time (``include_str!``). It
lists every file the onboarding screen downloads on first launch, with its
size and SHA-256 so interrupted or corrupted downloads are detected.

Usage::

    python desktop/scripts/make_manifest.py                       # hashes only
    python desktop/scripts/make_manifest.py --base-url https://cdn.example.com/kryptos
    KRYPTOS_MODEL_BASE_URL=https://cdn.example.com/kryptos python desktop/scripts/make_manifest.py

The base URL must serve each file at ``<base_url>/<path>`` (for example
``<base_url>/model_v2/model.safetensors``). GitHub Releases caps individual
assets at 2 GiB, while ``model.safetensors`` is ~2.8 GB, so host the files on
Hugging Face, Cloudflare R2 or any plain HTTPS bucket.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUTPUT = ROOT / "desktop" / "model-manifest.json"

# (manifest path, repository source path)
FILES = (
    ("model_v2/config.json", "training/model_v2/config.json"),
    ("model_v2/model.safetensors", "training/model_v2/model.safetensors"),
    ("model_v2/tokenizer.json", "training/model_v2/tokenizer.json"),
    ("model_v2/tokenizer_config.json", "training/model_v2/tokenizer_config.json"),
    ("vision/face_detection_yunet_2023mar.onnx", "models/face_detection_yunet_2023mar.onnx"),
    ("vision/latin_PP-OCRv5_rec_mobile.onnx", "models/latin_PP-OCRv5_rec_mobile.onnx"),
    # Downloaded by desktop/scripts/fetch_easyocr_models.py; used for Arabic OCR.
    ("easyocr/model/craft_mlt_25k.pth", "models/easyocr/model/craft_mlt_25k.pth"),
    ("easyocr/model/arabic.pth", "models/easyocr/model/arabic.pth"),
)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(8 * 1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def build(base_url: str) -> dict:
    files = []
    total = 0
    for manifest_path, source in FILES:
        path = ROOT / source
        if not path.is_file():
            raise FileNotFoundError(f"missing model file: {source}")
        size = path.stat().st_size
        digest = sha256_file(path)
        total += size
        files.append({"path": manifest_path, "size": size, "sha256": digest})
        print(f"  {manifest_path}: {size:,} bytes  sha256 {digest[:16]}...", file=sys.stderr)
    return {
        "schema": 1,
        "name": "kryptos-local-models-v1",
        "display_name": "Kryptos Local model bundle",
        "base_url": base_url.rstrip("/"),
        "total_bytes": total,
        "files": files,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--base-url",
        default=os.getenv("KRYPTOS_MODEL_BASE_URL", ""),
        help="HTTPS base URL serving the files listed in the manifest",
    )
    parser.add_argument("--output", type=Path, default=OUTPUT)
    args = parser.parse_args(argv)
    base_url = args.base_url.strip().rstrip("/")
    local = base_url.startswith(("http://127.0.0.1", "http://localhost"))
    if base_url and not base_url.startswith("https://") and not local:
        raise SystemExit("--base-url must be https:// (http://localhost is allowed for tests)")
    manifest = build(base_url)
    args.output.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(
        f"wrote {args.output} ({manifest['total_bytes']:,} bytes across "
        f"{len(manifest['files'])} files)",
        file=sys.stderr,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
