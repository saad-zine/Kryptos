# Kryptos

**Live:** [kryptosai.vercel.app](https://kryptosai.vercel.app)

https://github.com/user-attachments/assets/b16f1fd6-42c4-4261-a9e0-a127cbd10be2

Some things are meant to stay yours. Kryptos quietly finds the personal details hiding in your text, chats and documents and masks them before they travel, so you can share the work without sharing the person behind it. No drama, no data trail: just a calm, local-first wall between your private life and the models you use.


> **CV / portfolio write-up:** [docs/PROJECT_REPORT.md](docs/PROJECT_REPORT.md) — full project report with measured results, product strategy and monetization plan.

Local-first chat wall and document anonymizer. Paste text or upload a PDF/image, review detected PII, then download an anonymized copy. The fine-tuned detector, OCR, face detection, redaction and history run on your machine. Network calls happen only for model/WASM asset downloads and when you deliberately configure a provider or Groq key. See [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) for the full data-flow map and retention rules.

## What you get

- **Fine-tuned Moroccan PII model** — a 1.4B token classifier adapted to Moroccan French, Darija and Arabic. Micro F1 0.622 → **0.903** on a hand-written out-of-vocabulary set. See [docs/model-card.md](docs/model-card.md).
- **Chat wall** — send messages and files through your own model key; PII is replaced with stable tokens before anything is sent. Uploaded documents and images get a live **preview before sending**: toggle each detected value on or off (it is masked or left in clear), and switch face pixelation on or off for images. A staged trace shows each message moving through read → detect → tokenize → send, and replies are audited for the tokens they reference.
- **Protected spans in replies** — tokens (or their restored values) are highlighted green in the answer, with an "Originals" toggle and a per-reply audit line.
- **Direct upload** — drop a `.txt` file (or paste text) and download the anonymized copy, with confidence scores and a threshold control.
- **Optional Groq detector** — add a Groq API key in the Anonymize tab to find sensitive spans with Groq alongside the local model. Turn on **Pure LLM mode** to make Groq the only detector: the local model, regex/checksum rules and glossary are skipped, and Groq failures surface as errors instead of falling back. The key stays in browser storage. When enabled, source text up to 24k characters per pass is sent to Groq through the app's relay for that detection step only; long documents stay on the local model in combined mode.
- **De-detection** — swap tokens back to original values in replies, locally, after the model responds.
- **Document anonymization** — analyze PDFs and images in the browser (embedded PDF text when usable, local OCR word boxes when needed), review/toggle entities, add manual redaction boxes, then export an anonymized PNG or image-only PDF with metadata stripped. History is local (IndexedDB), supports previews/download/delete/retention, and keeps original files/values only when you opt in to "Keep originals in history". See [docs/SPIKE_TEXT_PDF.md](docs/SPIKE_TEXT_PDF.md) for why exported PDFs are rasterized in v1.
- **Local OCR** — the in-browser document pipeline uses Tesseract.js word boxes so detected entities can be redacted precisely; OCR runs only when the embedded PDF text layer is unusable, and English, French and Arabic are supported. Attachment/text extraction uses Docling with ONNX Runtime Web inside a Web Worker: EXIF orientation, deskew, denoise/contrast and an embedded-PDF quality gate run locally with progress and cancel. Only OCR model assets are downloaded on first use and cached for offline reuse; the document never leaves the browser.
- **Face blur / visual redaction** — detect faces with MediaPipe in the browser on images and on every rendered PDF page, then cover them in the review preview and exported document; add manual boxes for anything missed on images. Images and PDF pages are re-encoded from fresh canvases so source EXIF/GPS metadata is dropped.
- **Optional local Python pipeline** — `src/anonymizer/imaging/` provides a separate image/scanned-PDF pipeline (OpenCV preprocessing, geometry-aware OCR, YuNet face detection, PDF with an invisible selectable text layer) and an optional local HTTP API used by the "Blur faces → PDF" button. It blurs faces and its PDF text layer is raw OCR text, not anonymised; it never replaces the in-browser anonymized export. See [docs/OCR_NER_INTEGRATION.md](docs/OCR_NER_INTEGRATION.md).
- **Local-first** — detection, OCR, face detection, redaction and history run on this machine. API keys and settings stay in local browser storage. Provider chat messages and optional Groq detection are sent only after you configure that key; when hosted, those calls are relayed through the app's server function.
- **Hosted free tier** — the public website gives each visitor 3 anonymizations + 3 chat messages per UTC day using a server-held, budget-capped Groq key. Bring your own key for unlimited runs on the web.
- **Kryptos Local (desktop)** — a Tauri app for Windows, macOS (Apple silicon) and Linux that bundles the UI and local Python sidecars. First launch downloads the model bundle once (~3.1 GB, resumable, checksummed); after that everything runs on your machine: no account, no daily limit, BYOK only. See [desktop/README.md](desktop/README.md).
- **Synthetic leak suite** — `web/src/lib/privacy.test.ts` exercises masking, provider payloads, OCR word-box mapping, renderer drawing, PDF assembly, history sanitization, ledger bounds and model-cache keys with sentinel data; `tests/test_privacy.py` covers the Python service and fixture surfaces.

## Install

### Engine (Python)

```bash
git clone https://github.com/saad-zine/Kryptos.git
cd Kryptos
uv sync
```

### Detection service

The fine-tuned checkpoint lives in `training/model_v2` (about 2.8 GB, not committed). Start the local model:

```bash
python -m anonymizer.service            # http://127.0.0.1:8123
curl http://127.0.0.1:8123/health
```

Endpoints: `GET /health`, `POST /detect` (`{"text": "...", "threshold": 0.5}`), `POST /anonymize` (`{"text": "...", "prior": [...]}`). Service options use `KRYPTOS_MODEL_DIR`, `KRYPTOS_PORT`, `KRYPTOS_ORIGINS` (legacy `NEMO_*` names still work). If the service is not running the web app falls back to its built-in regex rules and reports `regex fallback` in the Anonymize tab.

### Web app (localhost)

```bash
cd web
npm install
npm run dev                         # http://localhost:3000
```

### Run the web app and optional Python API together

```bash
cd web
npm run dev:all
```

Alternative from the repository root: `node scripts/dev-all.mjs`.
`Ctrl+C` stops both processes. Variables: `ANONYMIZER_API_PORT` and
`ANONYMIZER_WEB_PORT` change the default ports, and `VITE_ANONYMIZER_API_URL`
overrides the API URL. If 8000 or 3000 is already in use, the launcher picks the
next free port and passes the matching API URL to the web app (no
`WinError 10048`).

To run them separately:

```bash
uv run --extra api uvicorn anonymizer.api.app:app --host 127.0.0.1 --port 8000
cd web && npm run dev
```

### Hosted free tier (Vercel)

`kryptosai.vercel.app` runs a funnel around the open-source app: without a key
you get **3 anonymizations + 3 chat messages per UTC day** (hosted Groq models,
counted server-side), then you are pointed to Kryptos Local for unlimited use.
Adding your own provider key in Settings switches the site to unlimited BYOK.

- **Identity** — anonymous signed `httpOnly` device cookie, backed by a hashed
  IP ceiling so clearing cookies does not grant unlimited runs. No login.
- **Quota state** — Upstash Redis over REST (`UPSTASH_REDIS_REST_URL` /
  `UPSTASH_REDIS_REST_TOKEN`, or `KV_REST_API_URL` / `KV_REST_API_TOKEN`).
  Falls back to an in-memory counter when unset (local dev only).
- **Server-only variables** (`web/.env.example`): `GROQ_API_KEY` (budget-capped
  key; disables the hosted tier when empty), `QUOTA_SECRET` (≥32 random chars,
  signs the cookie and run passes), optional `KRYPTOS_FREE_CHAT_MODEL`,
  `KRYPTOS_FREE_DETECT_MODEL`, `KRYPTOS_HOSTED_CHAT`, `KRYPTOS_HOSTED_DETECT`
  and `KRYPTOS_GROQ_BASE_URL`.
- **Local mock** — `node scripts/mock-groq.mjs` serves an OpenAI-compatible mock
  on `127.0.0.1:4010`; point `KRYPTOS_GROQ_BASE_URL=http://127.0.0.1:4010/openai/v1`
  at it to exercise the hosted tier offline.

### Kryptos Local (desktop app)

Kryptos Local wraps the same web UI in a Tauri 2 shell with three local Python
sidecars (`kryptos-detect` :8123, `kryptos-relay` :8124, `kryptos-imaging`
:8765). Installers are published on [GitHub Releases](https://github.com/saad-zine/Kryptos/releases/latest)
under stable names: `Kryptos-Setup.exe`, `Kryptos.dmg` (Apple silicon) and
`Kryptos.AppImage` / `.deb` (Linux). The website `/download` page links to them.

```bash
# Build the desktop SPA, Python sidecars and installer locally (see desktop/README.md)
cd web && npm run build:desktop && cd ..
python desktop/scripts/build_sidecars.py          # PyInstaller -> desktop/src-tauri/binaries
cd desktop && npx @tauri-apps/cli@2.13.1 build    # -> src-tauri/target/release/bundle
```

- **First run** — the shell downloads the 8 model files listed in
  `desktop/model-manifest.json` (~3.1 GB) from `KRYPTOS_MODEL_BASE_URL` with
  resume, progress and SHA-256 verification, then starts the sidecars.
- **Free hosted chat fallback** — without a provider key, desktop chat calls the
  website's `/api/free/*` endpoints, which meter 3 hosted Groq messages per UTC
  day by hashed IP (no cookie jar, no API key). Adding your own key in Settings
  routes chat through the local relay sidecar instead and is unlimited; desktop
  anonymization always uses the on-device model. `VITE_KRYPTOS_HOSTED_URL`
  overrides the hosted base URL (defaults to `https://kryptosai.vercel.app`).
- **Dev mode** — `python -m anonymizer.desktop <detect|relay|imaging>` plus
  `cd web && npm run dev:desktop` (http://localhost:1420), or
  `cd desktop && npx @tauri-apps/cli@2.13.1 dev` with the repository's Python env
  and local model files.
- **Releases** — `.github/workflows/release.yml` builds Windows/macOS
  arm64/Linux on `v*` tags or manual dispatch and publishes the installers plus
  `latest.json` (the in-app update check links to the release page). Set the
  repository variable `KRYPTOS_MODEL_BASE_URL` to the public HTTPS bucket that
  serves `model_v2/`, `vision/` and `easyocr/model/`.

Full build, signing, hosting and troubleshooting notes live in
[desktop/README.md](desktop/README.md).

### Privacy data flow

| Path | Leaves the machine? | Notes |
| --- | --- | --- |
| Paste text, PDF/image analysis, OCR, face detection, manual boxes, PNG/PDF export, local regex/checksum detection | No | Runs in the browser; first use downloads OCR/MediaPipe assets from public CDNs (no document data). |
| Fine-tuned Python detector service (`127.0.0.1:8123`) | No | Loopback only; app falls back to built-in rules if it is not running. |
| Optional Python face-blur PDF API (`127.0.0.1:8000`) | No | Loopback only and opt-in via "Blur faces → PDF"; returns a face-blurred PDF whose text layer is raw OCR text, not anonymised. The in-browser anonymized export stays the default. |
| Chat through your provider key | Yes | Masked messages/attachments go through the app's server-function relay to your configured provider. Run the app locally for strict local-only operation. |
| Optional Groq detector | Yes, only if enabled | Source text (≤24k chars per pass) and your Groq key go through the relay to Groq. Off by default. Pure LLM mode uses only Groq (no local model, regex rules or glossary) and surfaces errors. |
| Hosted free tier (no key configured) | Yes | Masked chat messages or the first pages of a document go to Groq with the site's budget-capped key, capped at 3 anonymizations + 3 chat messages per visitor per UTC day. Quota counters live in Upstash Redis keyed by an anonymous device id and a hashed IP. |
| Kryptos Local desktop app | No (except your chosen AI provider or free hosted chat) | Sidecars bind `127.0.0.1` only; the model bundle is downloaded once from the configured HTTPS host; chat/model calls go through the local relay to the provider whose key you configured. Without a key, chat falls back to the website's `/api/free/*` endpoints (masked messages only, 3 per UTC day per hashed IP, no cookie). |
| Document history | Local only | IndexedDB; original file/value/text retained only when "Keep originals in history" is enabled. Retention options: keep until deleted or 7/30/90 days. |
| Token ledger (`localStorage["kryptos-vault"]`) | Local only | Capped at 200 unique entries, deduplicated; stores token mapping and chat/activity state. |
| OCR model cache (`Cache Storage["nemo-ocr-models-v1"]`) | Local only | Model/dictionary assets keyed by model URL only, never document content. |

Read the full threat model, retention table and limitations in [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md). Synthetic sentinel fixtures live in `tests/fixtures/sentinel/` and are covered by `web/src/lib/privacy.test.ts` and `tests/test_privacy.py`.

## Docker

```bash
docker build -t kryptos-web ./web
docker run -p 3000:3000 kryptos-web
```

The app is available at `http://localhost:3000`.

## Usage

1. Open `http://localhost:3000`.
2. In **Settings**, add your provider API key (OpenAI, Anthropic, Gemini, Groq, xAI, or any OpenAI-compatible URL).
3. Go to **Anonymize** to paste text or upload a file and download the redacted copy.
4. Go to **Face blur** to upload a CV or document photo, review the detected faces and download a copy with the faces hidden.
5. Go to **Chat** to send messages. Sensitive spans are stripped before they reach your model. Turn on "Restore tokens in replies" to de-detect the model's answers locally.

## Tests

```bash
# Python engine, service, privacy and imaging suite
uv sync --dev
uv run pytest
uv run ruff check src tests

# Privacy sentinel tests only
uv run pytest tests/test_privacy.py tests/test_service.py
```

```bash
# Web app: typecheck, lint, unit + sentinel tests, production build
cd web
npm run typecheck && npm run lint && npm run test && npm run build

# Privacy sentinel suite only (Node 24 built-in runner)
node --test src/lib/privacy.test.ts
```

```bash
# OCR benchmark (synthetic fixtures, local models; run from the repo root)
uv run python training/ocr_bench.py
# Partial run: merges into the existing report unless --replace is passed
uv run python training/ocr_bench.py --configs baseline_eng_only_raw multilingual_raw
```

The web OCR tests (`web/src/lib/ocr/*.test.ts`) cover preprocessing
(rotation/deskew, conditional denoise, contrast, resize), embedded-text quality
fallback and the offline model cache without any network. The Python benchmark
writes `training/ocr_bench.json` (CER/WER/field recall/latency, baseline
`eng`-only vs multilingual and multilingual+preprocess; a partial `--configs`
run keeps the other configurations already present). See
`tests/fixtures/ocr/manifest.json` for the synthetic fixture matrix.

Latest local CPU run on the 10 synthetic fixtures (lower CER/WER is better):

| Config | CER | WER | Field recall |
| --- | ---: | ---: | ---: |
| `baseline_eng_only_raw` | 0.179 | 0.227 | 0.758 |
| `multilingual_raw` | 0.069 | 0.086 | 0.900 |
| `multilingual_preprocessed` | 0.043 | 0.052 | 0.917 |

Per-fixture metrics, preprocessing steps and latency are recorded in
`training/ocr_bench.json`.

The OCR browser benchmark driver is `training/ocr_browser_bench.{py,mjs}`; its
recorded preset results are in `training/ocr_browser_bench.json`.

CI runs the same web, privacy and Python checks in
`.github/workflows/ci.yml`.

## OCR / face anonymisation pipeline (Python)

`src/anonymizer/imaging/` provides an image / scanned-PDF pipeline: OpenCV
preprocessing, geometry-aware OCR (RapidOCR PP-OCRv5 Latin for FR/EN with
EasyOCR for AR; EasyOCR fallback), independent face detection (YuNet),
entity ↔ bounding-box mapping with an abstract NER contract, and a
downloadable PDF (faces blurred, one PDF page per source page, invisible
selectable/copyable OCR text layer aligned on the original OCR boxes with
Unicode/RTL fidelity — no visible transcription under the image). See
[docs/OCR_NER_INTEGRATION.md](docs/OCR_NER_INTEGRATION.md).

```bash
uv run python scripts/download_yunet.py          # face model (auto-downloaded by dev:all)
uv run python scripts/download_ocr_models.py     # PP-OCRv5 Latin OCR model (auto-downloaded by dev:all)
uv run python -m anonymizer.imaging.cli scan.pdf -o anonymized.pdf

# Optional local HTTP API (used by the web "Blur faces → PDF" panel)
uv run --extra api uvicorn anonymizer.api.app:app --host 127.0.0.1 --port 8000
```

In the web app, upload an image or scanned PDF on the **Anonymize** page and
use the optional **Blur faces → PDF** panel: once processed, the panel previews
the Python-service PDF itself (blurred faces + invisible text layer) and offers
**Download PDF**. Its text layer is raw OCR text, not anonymised, so it never
replaces the in-browser anonymized copy and its safe export. Set
`VITE_ANONYMIZER_API_URL` if the API is not on `http://localhost:8000`; see
`web/.env.example`.

## License note

`training/spike_text_pdf.py` is a spike-only prototype using PyMuPDF (AGPL-3.0
or commercial) as a Python `dev` extra only; it is not imported by the web app
or shipped service. See [docs/SPIKE_TEXT_PDF.md](docs/SPIKE_TEXT_PDF.md).
