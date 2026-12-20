"""Resume the OpenMed model download over HTTP and place real files in the HF snapshot folder."""

from __future__ import annotations

import os
import shutil
import sys
from pathlib import Path

import requests

REPO = "OpenMed/privacy-filter-multilingual-v2"
REVISION = "0d0c0430fa386435ace1d9f842f0f966903a9ac8"
SNAPSHOT = Path(".hf-cache") / "models--OpenMed--privacy-filter-multilingual-v2" / "snapshots" / REVISION
BLOBS = Path(".hf-cache") / "models--OpenMed--privacy-filter-multilingual-v2" / "blobs"
FILES = {
    "model.safetensors": 2799225250,
    "tokenizer.json": 27868174,
    "config.json": 17212,
    "tokenizer_config.json": 234,
    "README.md": 8953,
    ".gitattributes": 1570,
}


def download(name: str, expected: int) -> None:
    dest = SNAPSHOT / name
    partial = BLOBS / f"{name}.part"
    url = f"https://huggingface.co/{REPO}/resolve/{REVISION}/{name}"
    if dest.exists() and not dest.is_symlink() and dest.stat().st_size == expected:
        print(f"ok {name}", flush=True)
        return
    have = partial.stat().st_size if partial.exists() else 0
    if have > expected:
        partial.unlink()
        have = 0
    if have < expected:
        headers = {"Range": f"bytes={have}-"} if have else {}
        with requests.get(url, headers=headers, stream=True, timeout=60) as r:
            r.raise_for_status()
            mode = "ab" if have else "wb"
            with partial.open(mode) as f:
                for chunk in r.iter_content(chunk_size=8 * 1024 * 1024):
                    f.write(chunk)
                    have += len(chunk)
                    if have % (256 * 1024 * 1024) < 8 * 1024 * 1024:
                        print(f"{name}: {have / 1e6:.0f} MB", flush=True)
    size = partial.stat().st_size
    if size != expected:
        raise SystemExit(f"{name}: got {size} bytes, expected {expected}")
    if dest.is_symlink() or dest.exists():
        dest.unlink()
    shutil.move(str(partial), str(dest))
    print(f"done {name}", flush=True)


def main() -> None:
    os.chdir(Path(__file__).resolve().parents[1])
    SNAPSHOT.mkdir(parents=True, exist_ok=True)
    BLOBS.mkdir(parents=True, exist_ok=True)
    for name, size in FILES.items():
        download(name, size)
    print("all files ready", flush=True)


if __name__ == "__main__":
    sys.exit(main())
