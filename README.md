# KRIPTOS

Local-first chat wall for anonymizing documents and texts. Paste text or upload a file, get an anonymized version back. De-detection restores the original values locally. Everything runs in the browser — nothing leaves your machine.

## What you get

- **Chat wall** — send messages and files through your own model key; PII is replaced with stable tokens before anything is sent.
- **Direct upload** — drop a `.txt` file (or paste text) and download the anonymized copy.
- **De-detection** — swap tokens back to original values in replies, locally, after the model responds.
- **Document text processing** — read and anonymize text files client-side.
- **Local OCR** — extract text from images and scanned PDFs with Docling and ONNX Runtime Web, then anonymize it. EXIF orientation, deskew, denoise/contrast and embedded-PDF quality checks run locally inside a Web Worker; progress and cancel are exposed. Only the OCR models are downloaded on first use, then kept in Cache Storage for offline use; the document never leaves the browser.
- **Face blur** — detect faces in a CV or document image, then pixelate, blur or cover them before sharing. The face model runs in the browser; the image never leaves your machine.
- **Local-first** — detection and redaction happen in this browser. Your API key stays in local storage.

## Install

### Engine (Python)

```bash
git clone https://github.com/Seddzz/Nemo.git
cd Nemo
uv sync
```

### Web app (localhost)

```bash
cd web
npm install
npm run dev                         # http://localhost:3000
```

### Tout lancer en une seule commande (API Python + site web)

```bash
cd web
npm run dev:all
```

Alternative depuis la racine du projet : `node scripts/dev-all.mjs`.
`Ctrl+C` arrête les deux processus. Variables : `ANONYMIZER_API_PORT` et
`ANONYMIZER_WEB_PORT` pour changer les ports par défaut, `VITE_ANONYMIZER_API_URL`
pour surcharger l'URL de l'API. Si 8000 ou 3000 est déjà occupé, le lanceur
choisit automatiquement le port suivant libre et transmet la bonne URL d'API au
web (pas de `WinError 10048`).

Pour lancer séparément :

```bash
uv run --extra api uvicorn anonymizer.api.app:app --host 127.0.0.1 --port 8000
cd web && npm run dev
```

## Docker

```bash
docker build -t nemo-web ./web
docker run -p 3000:3000 nemo-web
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
# Python engine
uv run --extra dev pytest

# Web app
cd web
npm run typecheck && npm run lint && npm test && npm run build

# OCR benchmark (synthetic fixtures, local models)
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

# Optional local HTTP API (used by the web "Anonymised PDF" panel)
uv run --extra api uvicorn anonymizer.api.app:app --host 127.0.0.1 --port 8000
```

In the web app, upload an image or scanned PDF on the **Anonymize** page and
use **Blur faces → PDF**: once processed, the right panel previews the final PDF
itself (blurred faces + invisible text layer) and offers **Download PDF**. The
raw source image is only shown as input preview, never as the final result. Set
`VITE_ANONYMIZER_API_URL` if the API is not on `http://localhost:8000`; see
`web/.env.example`.
