"""Write the update-feed JSON published next to the Kryptos Local installers.

The desktop shell polls
``https://github.com/saad-zine/Kryptos/releases/latest/download/latest.json`` once
the app is ready and offers a link when ``version`` is newer than the running
build. Installers keep stable asset names (``Kryptos-Setup.exe``, ``Kryptos.dmg``,
``Kryptos.AppImage``) so ``releases/latest/download/<asset>`` always resolves to
the newest release.

Usage::

    python desktop/scripts/make_latest_json.py --output dist/latest.json
    python desktop/scripts/make_latest_json.py --notes-file desktop/RELEASE_NOTES.md
"""

from __future__ import annotations

import argparse
import json
import re
from datetime import UTC, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TAURI_CONF = ROOT / "desktop" / "src-tauri" / "tauri.conf.json"
DEFAULT_REPO = "saad-zine/Kryptos"
PLATFORM_ASSETS = {
    "windows-x86_64": "Kryptos-Setup.exe",
    "darwin-aarch64": "Kryptos.dmg",
    "linux-x86_64": "Kryptos.AppImage",
}


def default_notes(version: str) -> str:
    return (
        f"Kryptos Local {version}: unlimited on-device anonymization, chat with "
        "your own key or 3 free hosted messages/day, first-run model download "
        "with resume and checksum verification."
    )


def read_version(conf_path: Path = TAURI_CONF) -> str:
    conf = json.loads(conf_path.read_text(encoding="utf-8"))
    version = str(conf.get("version", "")).strip()
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?", version):
        raise SystemExit(f"invalid version in {conf_path}: {version!r}")
    return version


def build_feed(
    version: str,
    notes: str,
    repo: str = DEFAULT_REPO,
    published: str | None = None,
) -> dict:
    base = f"https://github.com/{repo}"
    return {
        "version": version,
        "notes": notes.strip(),
        "pub_date": published or datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "url": f"{base}/releases/latest",
        "platforms": {
            platform: f"{base}/releases/latest/download/{asset}"
            for platform, asset in PLATFORM_ASSETS.items()
        },
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", default="", help="Defaults to tauri.conf.json's version.")
    parser.add_argument("--notes", default="", help="Release notes text.")
    parser.add_argument("--notes-file", type=Path, default=None, help="Read notes from a file.")
    parser.add_argument("--repo", default=DEFAULT_REPO, help="owner/name of the GitHub repository.")
    parser.add_argument("--published", default="", help="RFC 3339 timestamp (default: now UTC).")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(argv)

    version = args.version or read_version()
    notes = args.notes
    if args.notes_file is not None:
        notes = args.notes_file.read_text(encoding="utf-8")
    feed = build_feed(
        version, notes or default_notes(version), args.repo, args.published or None
    )
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(feed, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {args.output} (version {feed['version']})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
