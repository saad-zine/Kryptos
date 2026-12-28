"""Build the three Kryptos Local Python sidecars with PyInstaller.

Each sidecar is a standalone ``--onefile`` executable named after its Tauri
``externalBin`` entry with the Rust target triple appended, for example::

    desktop/src-tauri/binaries/kryptos-detect-x86_64-pc-windows-msvc.exe

That is the layout ``tauri build`` expects for ``bundle.externalBin``.

Usage::

    python desktop/scripts/build_sidecars.py
    python desktop/scripts/build_sidecars.py --only relay
    python desktop/scripts/build_sidecars.py --target-triple aarch64-apple-darwin

Requirements: ``pip install pyinstaller`` plus the project dependencies
(``pip install -e ".[api]"``). Build on the target OS with CPU-only PyTorch.
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DESKTOP = ROOT / "desktop"
ENTRY_DIR = DESKTOP / "sidecars"
BUILD_DIR = DESKTOP / "build" / "sidecars"
DEFAULT_BIN_DIR = DESKTOP / "src-tauri" / "binaries"

ROLES = ("detect", "relay", "imaging")

# PyInstaller flags shared by every sidecar.
COMMON = [
    "--noconfirm",
    "--clean",
    "--onefile",
    "--console",
    "--log-level",
    "WARN",
    "--paths",
    str(ROOT / "src"),
    "--collect-submodules",
    "uvicorn",
    "--hidden-import",
    "fastapi",
    "--hidden-import",
    "starlette",
    "--hidden-import",
    "pydantic",
    "--hidden-import",
    "anyio",
    "--hidden-import",
    "python_multipart",
    "--hidden-import",
    "multipart",
    # uvicorn picks its protocol/loop implementations dynamically.
    "--hidden-import",
    "uvicorn.logging",
    "--hidden-import",
    "uvicorn.loops.auto",
    "--hidden-import",
    "uvicorn.loops.asyncio",
    "--hidden-import",
    "uvicorn.protocols.http.auto",
    "--hidden-import",
    "uvicorn.protocols.http.h11_impl",
    "--hidden-import",
    "uvicorn.protocols.http.httptools_impl",
    "--hidden-import",
    "uvicorn.protocols.websockets.auto",
    "--hidden-import",
    "uvicorn.lifespan.on",
]

# Heavy libraries each sidecar does not need, so installers stay small.
NOT_NEEDED_BY_RELAY = [
    "torch",
    "torchvision",
    "transformers",
    "tokenizers",
    "safetensors",
    "numpy",
    "cv2",
    "onnxruntime",
    "easyocr",
    "rapidocr_onnxruntime",
    "pymupdf",
    "fpdf",
    "PIL",
    "scipy",
    "faker",
    "matplotlib",
    "IPython",
    "pytest",
    "tkinter",
]
NOT_NEEDED_BY_DETECT = [
    "torchvision",
    "cv2",
    "onnxruntime",
    "easyocr",
    "rapidocr_onnxruntime",
    "pymupdf",
    "fpdf",
    "scipy",
    "matplotlib",
    "IPython",
    "pytest",
    "tkinter",
]
NOT_NEEDED_BY_IMAGING = [
    "transformers",
    "tokenizers",
    "safetensors",
    "matplotlib",
    "IPython",
    "pytest",
    "tkinter",
]

ROLE_FLAGS: dict[str, list[str]] = {
    "detect": [
        "--name",
        "kryptos-detect",
        # transformers resolves model architectures by name at runtime.
        "--collect-all",
        "transformers",
        "--collect-all",
        "tokenizers",
        "--collect-all",
        "safetensors",
    ]
    + [flag for module in NOT_NEEDED_BY_DETECT for flag in ("--exclude-module", module)],
    "relay": [
        "--name",
        "kryptos-relay",
    ]
    + [flag for module in NOT_NEEDED_BY_RELAY for flag in ("--exclude-module", module)],
    "imaging": [
        "--name",
        "kryptos-imaging",
        # EasyOCR ships character dictionaries; RapidOCR ships its det/rec models.
        "--collect-all",
        "easyocr",
        "--collect-all",
        "rapidocr_onnxruntime",
        "--collect-all",
        "pymupdf",
        "--collect-all",
        "fitz",
        "--collect-all",
        "fpdf",
    ]
    + [flag for module in NOT_NEEDED_BY_IMAGING for flag in ("--exclude-module", module)],
}


def rust_host_triple() -> str:
    """Return ``rustc -vV``'s host triple (or a sensible fallback)."""
    try:
        output = subprocess.run(
            ["rustc", "-vV"], capture_output=True, text=True, check=True, timeout=30
        ).stdout
        for line in output.splitlines():
            if line.startswith("host:"):
                return line.split(":", 1)[1].strip()
    except (OSError, subprocess.SubprocessError):
        pass
    if sys.platform == "win32":
        return "x86_64-pc-windows-msvc"
    if sys.platform == "darwin":
        return "aarch64-apple-darwin" if os.uname().machine == "arm64" else "x86_64-apple-darwin"
    return "x86_64-unknown-linux-gnu"


def sidecar_filename(stem: str, triple: str) -> str:
    suffix = ".exe" if sys.platform == "win32" else ""
    return f"{stem}-{triple}{suffix}"


def build_role(role: str, triple: str, bin_dir: Path) -> Path:
    name = f"kryptos-{role}"
    entry = ENTRY_DIR / f"{role}.py"
    if not entry.is_file():
        raise FileNotFoundError(f"missing sidecar entry point: {entry}")
    dist_dir = BUILD_DIR / "dist" / role
    work_dir = BUILD_DIR / "work" / role
    spec_dir = BUILD_DIR / "spec" / role
    for stale in (dist_dir, work_dir):
        if stale.exists():
            shutil.rmtree(stale)

    command = [
        sys.executable,
        "-m",
        "PyInstaller",
        *COMMON,
        *ROLE_FLAGS[role],
        "--distpath",
        str(dist_dir),
        "--workpath",
        str(work_dir),
        "--specpath",
        str(spec_dir),
        str(entry),
    ]
    print(f"[sidecar] building {name} for {triple}", flush=True)
    started = time.time()
    env = dict(os.environ)
    env.setdefault("PYINSTALLER_CONFIG_DIR", str(BUILD_DIR / "cache"))
    subprocess.run(command, check=True, env=env)
    suffix = ".exe" if sys.platform == "win32" else ""
    built = dist_dir / f"{name}{suffix}"
    if not built.is_file():
        candidates = sorted(dist_dir.glob(f"{name}*"))
        if not candidates:
            raise FileNotFoundError(f"PyInstaller did not produce {built}")
        built = candidates[0]
    bin_dir.mkdir(parents=True, exist_ok=True)
    target = bin_dir / sidecar_filename(name, triple)
    if target.exists():
        target.unlink()
    shutil.copy2(built, target)
    size_mb = target.stat().st_size / (1024 * 1024)
    print(
        f"[sidecar] {target.relative_to(ROOT)} ({size_mb:.1f} MB, {time.time() - started:.0f}s)",
        flush=True,
    )
    return target


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--only",
        action="append",
        choices=ROLES,
        help="build only this sidecar (repeatable); default: all three",
    )
    parser.add_argument(
        "--target-triple",
        default=os.environ.get("KRYPTOS_TARGET_TRIPLE") or rust_host_triple(),
        help="Rust target triple used in the output filename (default: rustc host)",
    )
    parser.add_argument(
        "--bin-dir",
        type=Path,
        default=DEFAULT_BIN_DIR,
        help="output directory (default: desktop/src-tauri/binaries)",
    )
    args = parser.parse_args(argv)
    roles = args.only or list(ROLES)
    triple = args.target_triple.strip()
    if not triple:
        parser.error("target triple must not be empty")
    try:
        import PyInstaller  # noqa: F401
    except ImportError:
        print(
            "PyInstaller is not installed. Run: python -m pip install pyinstaller",
            file=sys.stderr,
        )
        return 2
    bin_dir = args.bin_dir if args.bin_dir.is_absolute() else (ROOT / args.bin_dir)
    for role in roles:
        build_role(role, triple, bin_dir)
    print(f"[sidecar] done: {', '.join(roles)} -> {bin_dir}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
