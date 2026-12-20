# Kryptos

> **CV / portfolio write-up:** [docs/PROJECT_REPORT.md](docs/PROJECT_REPORT.md) — full project report with measured results, product strategy and monetization plan.

Local-first chat wall for anonymizing documents and texts. Paste text or upload a file, get an anonymized version back. De-detection restores the original values locally. The detector, the web app and every model run on your machine — nothing is sent anywhere except the messages you deliberately relay to your own provider key.

## What you get

- **Fine-tuned Moroccan PII model** — a 1.4B token classifier adapted to Moroccan French, Darija and Arabic. Micro F1 0.622 → **0.903** on a hand-written out-of-vocabulary set. See [docs/model-card.md](docs/model-card.md).
- **Chat wall** — send messages and files through your own model key; PII is replaced with stable tokens before anything is sent. Uploaded documents and images get a live **preview before sending**: toggle each detected value on or off (it is masked or left in clear), and switch face pixelation on or off for images. A staged trace shows each message moving through read → detect → tokenize → send, and replies are audited for the tokens they reference.
- **Protected spans in replies** — tokens (or their restored values) are highlighted green in the answer, with an "Originals" toggle and a per-reply audit line.
- **Direct upload** — drop a `.txt` file (or paste text) and download the anonymized copy, with confidence scores and a threshold control.
- **Optional Groq detector** — add a Groq API key in the Anonymize tab to find sensitive spans with Groq alongside the local model. The key stays in browser storage; detection text is sent to Groq for that pass, and long documents stay on the local model.
- **De-detection** — swap tokens back to original values in replies, locally, after the model responds.
- **Document text processing** — read and anonymize text files client-side.
- **Local OCR** — extract text from images and scanned PDFs with Tesseract.js, then anonymize it. Only the OCR language model is downloaded; the document stays in the browser.
- **Face blur** — detect faces in a CV or document image, then pixelate, blur or cover them before sharing. The face model runs in the browser; the image never leaves your machine.
- **Local-first** — detection and redaction run on this machine. Your API key stays in local storage.

## Install

### Engine (Python)

```bash
git clone https://github.com/Seddzz/Nemo.git
cd Nemo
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

### Tests

```bash
# Engine + service (9 tests, no model download: the service uses a fake detector)
uv run pytest tests/test_service.py

# Web app
cd web
npm run typecheck && npm run lint && npm run build
```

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
# Python engine
uv sync --dev
uv run pytest

# Web app
cd web
npm run typecheck && npm run lint && npm run build
```
