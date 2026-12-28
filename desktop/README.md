# Kryptos Local (desktop app)

Kryptos Local is the unlimited desktop edition of Kryptos. It bundles the same
web UI as a Tauri 2 shell together with three local Python sidecars and runs
everything on the user's machine:

| Piece | Port | What it does |
| --- | --- | --- |
| `kryptos-detect` | 8123 | Fine-tuned PII model + masking service (`anonymizer.service`) |
| `kryptos-relay` | 8124 | BYOK chat, model discovery and Groq JSON detection proxy |
| `kryptos-imaging` | 8765 | OCR, face blur and PDF anonymisation API (`anonymizer.api.app`) |

The desktop bundle holds no server-held key. Without a provider key, chat
automatically uses the public website's free hosted tier (`/api/free/quota`,
`/api/free/chat`, `/api/free/chat-run`, `/api/free/refund`): 3 hosted Groq
messages per UTC day per hashed client IP, enforced server-side on the website.
Adding your own API key in Settings routes chat through the local relay sidecar
(`127.0.0.1:8124`) and is unlimited; anonymization always uses the on-device
model. Set `VITE_KRYPTOS_HOSTED_URL` at build time to point the app at a
different deployment (defaults to `https://kryptosai.vercel.app`; desktop dev
on `http://localhost:1420` uses `http://localhost:3000`).

On first launch the shell checks `model-manifest.json`, downloads the ~3.1 GB
model bundle once (resumable, SHA-256 verified) and only then starts the
sidecars.

## Layout

```
desktop/
  src-tauri/           Tauri 2 Rust shell
    src/models.rs      manifest, status, resumable download, SHA-256 verification
    src/engines.rs     sidecar spawn (bundled binary or dev Python), health, logs
    src/lib.rs         Tauri commands + single-instance + update link
    tauri.conf.json    window, bundle, sidecar externalBin entries
    capabilities/      Tauri permissions
  sidecars/            PyInstaller entry points (detect, relay, imaging)
  scripts/
    build_sidecars.py  builds the three sidecars with the target triple suffix
    make_manifest.py   hashes model files -> model-manifest.json
    fetch_easyocr_models.py  downloads the EasyOCR weights for local dev
    make_latest_json.py      writes the update feed (latest.json)
  model-manifest.json  embedded model list (sizes, SHA-256, base URL)
  ../web/              frontend (Vite desktop mode, hash history, local relay)
```

## Requirements

- Node 22+ (CI uses Node 24) and Python 3.11–3.13.
- Rust stable (MSVC on Windows, Apple clang on macOS, gcc on Linux) and the
  platform Tauri prerequisites: WebView2 (Windows), Xcode CLT (macOS),
  `libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`,
  `patchelf` (Linux).
- CPU-only PyTorch (`pip install torch torchvision --index-url
  https://download.pytorch.org/whl/cpu`) plus `pip install -e ".[api,ocr]"` and
  `pip install pyinstaller`.

## Local development

```bash
# 1. Start the Python sidecars against the repository's local models
#    (training/model_v2, models/*.onnx, models/easyocr/model/*.pth)
.venv/Scripts/python.exe -m anonymizer.desktop detect
.venv/Scripts/python.exe -m anonymizer.desktop relay
.venv/Scripts/python.exe -m anonymizer.desktop imaging
# or just the relay + detect if you only need chat / anonymize:
python -m anonymizer.desktop relay

# 2. Desktop frontend in a browser on http://localhost:1420
cd web
npm run dev:desktop

# 3. Or run inside the Tauri window (uses the repository Python env in debug)
cd desktop
npx @tauri-apps/cli@2.13.1 dev
```

Debug builds of the shell spawn `python -m anonymizer.desktop <role>` (resolved
from `.venv` or `KRYPTOS_PYTHON`) when a repository checkout is detected, so
you can iterate on the Python code without rebuilding sidecars. Set
`KRYPTOS_SIDECAR_MODE=bundled` to force the packaged binaries or
`KRYPTOS_SIDECAR_MODE=python` to force the interpreter path.

Environment variables understood by the shell:

| Variable | Purpose |
| --- | --- |
| `KRYPTOS_MODELS_DIR` | Override the model folder (default: app local data `models/`) |
| `KRYPTOS_MODEL_BASE_URL` | Runtime override for the model download base URL |
| `KRYPTOS_SIDECAR_MODE` | `bundled` or `python` |
| `KRYPTOS_PYTHON` | Python executable for `KRYPTOS_SIDECAR_MODE=python` |

The detector runs on CPU with bfloat16 weights (~2.8 GB RAM, loads in ~10 s on a
4-core laptop); `ANONYMIZER_DTYPE=float32` overrides it on machines with more
memory, and `DEVICE=cuda` uses a local GPU when available.

In a repository checkout, existing local model files are used directly
(`training/model_v2`, `models/vision`, `models/easyocr/model`) with no download.

Runtime files live under app local data:

- `models/`: the downloaded model bundle (~3.1 GB after first launch).
- `sidecar-tmp/`: PyInstaller onefile extraction folders for the three
  sidecars. The shell redirects `TEMP`/`TMP`/`TMPDIR` there, clears stale
  folders at startup and removes it again on exit so hard-killed sidecars do
  not leak `_MEI*` directories into the system temp folder.

## Model bundle and hosting

`desktop/model-manifest.json` lists the 8 files downloaded on first launch
(`model_v2/*`, `vision/*`, `easyocr/model/*`) with their sizes and SHA-256.
Regenerate it whenever the model files change:

```bash
python desktop/scripts/make_manifest.py
# bake a base URL (public HTTPS bucket serving <base_url>/<path>):
python desktop/scripts/make_manifest.py --base-url https://cdn.example.com/kryptos
```

The base URL can also come from a runtime environment variable
(`KRYPTOS_MODEL_BASE_URL`) or a build-time environment variable of the same
name (set the repository variable in GitHub Actions for release builds). Open
file URLs must start with `https://` (localhost HTTP is allowed for testing).
GitHub Release assets are capped at 2 GiB, so host the bundle on Hugging Face,
Cloudflare R2 or any plain HTTPS bucket:

```
<base_url>/model_v2/config.json
<base_url>/model_v2/model.safetensors
<base_url>/model_v2/tokenizer.json
<base_url>/model_v2/tokenizer_config.json
<base_url>/vision/face_detection_yunet_2023mar.onnx
<base_url>/vision/latin_PP-OCRv5_rec_mobile.onnx
<base_url>/easyocr/model/craft_mlt_25k.pth
<base_url>/easyocr/model/arabic.pth
```

For local dev, `python desktop/scripts/fetch_easyocr_models.py` downloads the
EasyOCR weights into `models/easyocr/model/` (gitignored). `training/model_v2`
is also gitignored and regenerated with `training/train.py`.

## Building installers

```bash
# 1. Build the frontend SPA (emits web/dist-desktop/client)
cd web && npm run build:desktop && cd ..

# 2. Build the Python sidecars into desktop/src-tauri/binaries with the host triple
python desktop/scripts/build_sidecars.py --only relay   # one role
python desktop/scripts/build_sidecars.py                # detect + relay + imaging

# 3. Build the shell and installer
cd desktop
npx @tauri-apps/cli@2.13.1 build --bundles nsis         # Windows
npx @tauri-apps/cli@2.13.1 build --bundles app,dmg      # macOS (Apple silicon)
npx @tauri-apps/cli@2.13.1 build --bundles appimage,deb # Linux
```

`build_sidecars.py` writes `kryptos-<role>-<triple>.exe` (or without `.exe` on
macOS/Linux) because that is the naming `bundle.externalBin` expects. Pass
`--target-triple` when cross-compiling on the same OS; otherwise build on each
target OS.

## Releases and updates

`.github/workflows/release.yml` runs on `v*` tags or manual dispatch:
it builds the desktop SPA, sidecars and installers on Windows, macOS (arm64,
`macos-latest`) and Ubuntu 22.04, renames the outputs to stable asset names and
publishes a GitHub Release plus `latest.json`:

- `Kryptos-Setup.exe` (Windows NSIS, per-user install)
- `Kryptos.dmg` (macOS Apple silicon)
- `Kryptos.AppImage` (Linux) and `Kryptos.deb`
- `latest.json` — read by `check_update` from
  `https://github.com/saad-zine/Kryptos/releases/latest/download/latest.json`

The update check only links to the release page; there is no in-app download
or Tauri updater plugin/signing. Bump the version in both
`desktop/src-tauri/tauri.conf.json` and `desktop/src-tauri/Cargo.toml`, tag
`v<version>` and push.

Required GitHub repository variable for release builds:

| Name | Value |
| --- | --- |
| `KRYPTOS_MODEL_BASE_URL` | Public HTTPS base URL of the model bundle |

Optional code-signing secrets for Windows/macOS can be added later; unsigned
installers show the usual SmartScreen / Gatekeeper warnings.

Before tagging, verify locally:

```bash
cargo test --lib                 # in desktop/src-tauri
python -m pytest tests/test_relay.py
cd web && npm run typecheck && npm run lint && npm test && npm run build:desktop
```
