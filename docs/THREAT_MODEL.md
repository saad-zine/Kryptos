# Kryptos threat model and data-flow map

This document describes where document text, files, API keys and derived data
can go, which paths stay on the device, which paths use a remote service, and
how retention and leak regressions are verified. It accompanies issues
[#95](https://github.com/saad-zine/Kryptos/issues/95) and
[#99](https://github.com/saad-zine/Kryptos/issues/99).

## Trust boundaries at a glance

```text
┌──────────────────────────── Browser (your origin) ────────────────────────────┐
│ paste / upload                                                                 │
│   ├─ text/PDF/image ──► pdf.js, Tesseract.js (local OCR), MediaPipe (faces)    │
│   │                      └─► shared page model + token ledger                  │
│   ├─ render output ──► canvas re-encode (PNG) / fresh image-only PDF           │
│   ├─ history ────────► IndexedDB "kryptos-documents" (originals opt-in only)   │
│   ├─ settings ───────► localStorage "kryptos-vault" (keys, ledger, threads)    │
│   └─ model assets ───► Cache Storage "nemo-ocr-models-v1" + CDN requests       │
└───────────────┬───────────────────────────────┬────────────────────────────────┘
                │ localhost HTTP                │ HTTPS
                ▼                               ▼
   python -m anonymizer.service        app server function (relay)  ──► user's provider
   http://127.0.0.1:8123               (localhost in dev, Vercel when hosted)
   local fine-tuned model + regex      chat completions, optional Groq detector,
                                       model discovery (user API key)
```

There are three categories of network calls:

1. **Local-only (no network egress):** paste/text anonymization with the built-in
   regex/checksum rules, PDF/image analysis, Tesseract.js OCR, MediaPipe face
   detection, manual boxes, redaction, PNG/PDF export, history and the token
   ledger. Model/WASM assets for OCR and face detection are downloaded from
   public CDNs on first use; those requests carry no document bytes.
2. **Localhost service (loopback only):** when the Python service is running,
   the browser sends the current text (and prior token mappings) to
   `127.0.0.1:8123` for detection/anonymization. Traffic stays on the machine.
   If the service is not running, the app falls back to built-in rules.
3. **Explicit user-provider calls:** only after the user configures and enables
   them:
   - **Chat** sends the masked conversation (and masked attachments when the
     current message is the latest one) plus the user's API key to the configured
     provider through Kryptos' server-function relay (`web/src/lib/relay.ts`).
     In local development the relay runs in your local Node process; on a hosted
     deployment it runs in the host's serverless runtime before forwarding to the
     provider. Use a local deployment if you do not want the relay host in the
     path.
   - **Optional Groq detector** sends the source text of a pass (up to 24,000
     characters) plus the Groq API key to Groq through the same relay
     (`relayGroqDetect`). In combined mode longer documents stay on the local
     model; in **Pure LLM mode** only Groq runs (no local model, regex/checksum
     rules or glossary) and Groq errors are shown instead of silently falling
     back. The detector finds spans; the browser masks them locally with tokens
     or fakes.
   - **Model discovery** sends the selected provider's API key and base URL to
     the provider's `/models` endpoint through the relay.
   - **Built-in provider SDK calls** do not exist; all provider traffic goes
     through the relay or the local detector service.
4. **Hosted free tier (web, no key configured):** when `GROQ_API_KEY` is
   configured on the server, visitors without a provider key can spend 3
   anonymizations + 3 chat messages per UTC day against the server-held,
   budget-capped Groq key. Masked chat messages (or the source text of the first
   pages of a document for the hosted detector) go from the server function to
   Groq; the browser never sees the key. Quota counters are tracked server-side
   in Upstash Redis under keys derived from an anonymous signed device id and a
   hashed IP (`web/src/lib/quota-core.ts`, `quota-store.ts`).
5. **Kryptos Local desktop app:** the Tauri shell bundles the same web UI plus
   three Python sidecars bound to `127.0.0.1` (`kryptos-detect` :8123,
   `kryptos-relay` :8124, `kryptos-imaging` :8765). Chat/models/Groq detection
   with a configured key go through the local relay sidecar to the provider
   whose key the user saved; the desktop bundle holds no server-held key. The
   model bundle is downloaded once from the configured HTTPS host (URL +
   optional SHA-256 verification); after that, requests carry no document bytes
   except to the chosen provider or the optional free hosted chat path below.
6. **Desktop free hosted chat fallback (no key configured):** when the user has
   no provider key, desktop chat automatically calls the public website's
   `/api/free/quota`, `/api/free/chat`, `/api/free/chat-run` and
   `/api/free/refund` endpoints from the Tauri webview. Only the masked chat
   transcript is sent; the server-held Groq key never leaves the website.
   Because the desktop webview has no shared cookie jar, identity is the
   hashed client IP only (`desktop:`-prefixed HMAC, separate from the web
   bucket), with both quota counters set to 3 messages per UTC day per network.
   Run passes are signed, short-lived and single-use. Desktop anonymization
   always uses the on-device model and never calls hosted detection.

The app itself contains no analytics, advertising or error-telemetry SDK. Hosting
infrastructure can still keep standard request metadata (IP, path, timing) and
the serverless relay necessarily processes the request payload in memory.

## Data inventory and retention

| Location | What is stored | Retention / controls |
| --- | --- | --- |
| Browser memory | Current file/text, page model, OCR words, token hits, preview canvas | Lifetime of the tab; cleared on reload or cancel. Never uploaded unless a path above is enabled. |
| `localStorage["kryptos-vault"]` | Provider settings and API keys (including optional Groq key), **token ledger** (`kind`, original `value`, token), chat threads/messages (original + masked copies), activity summary | Ledger is deduplicated and capped at **200 distinct `kind:value` entries**; evicted oldest-first on save and rehydration (`web/src/lib/ledger.ts`). Threads are capped at 24; activity at 500 entries. Removing a chat/ledger or clearing site data removes these entries. Browser-level cleared data may remain in disk caches until the browser/OS reclaims it. |
| `IndexedDB["kryptos-documents"]` | Document records, page geometry, entity tokens/occurrences, output blob/thumbnail, and optional original file | **Original file, original entity values and page text are only persisted when "Keep originals in history" is enabled.** Otherwise `web/src/lib/history-sanitize.ts` blanks values and text spans while keeping geometry/tokens (`web/src/lib/document-history.ts`, `web/src/lib/document-store.ts`). Per-document delete and the **History retention** setting (`0` = keep until deleted, or 7/30/90 days via `pruneDocuments`) are enforced. |
| `Cache Storage["nemo-ocr-models-v1"]` | OCR model/dictionary assets keyed by model URL | Model files only; never document bytes or recognized text (`web/src/lib/ocr/model-cache.ts`). Safe to delete; will re-download. |
| HTTP/CDN cache | Tesseract.js core/traineddata and MediaPipe WASM/face model fetches | Public third-party assets; requests expose IP/user-agent and the asset URL, never the document. |
| Local Python service / desktop sidecars (`127.0.0.1:8123`, `:8124`, `:8765`) | In-memory request payload during a call; optional `.hf-cache` model weights; in the desktop app, downloaded models under app local data | Services bind to loopback and allow configured origins only; they do not log document text or echo rejected input in validation errors (`src/anonymizer/service.py`, `desktop.py`). Uvicorn access logs contain method/path/status, not bodies. |
| Hosted quota (`kryptos_device` cookie, Upstash Redis) | Anonymous random device UUID inside an HMAC-signed `httpOnly` cookie; per-day counters keyed by device id and HMAC-hashed IP; run nonces for refunds. Desktop free chat stores only IP-keyed counters (`desktop-ip:` + HMAC of `desktop:<ip>`), no cookie. No email, account or raw IP. | Signed with `QUOTA_SECRET`; counters expire with the UTC day. Clearing the cookie falls back to the hashed-IP ceiling (4 devices per IP per kind per day). Falls back to in-memory counters only when Redis is unset (dev). |
| User's provider / relay | Masked chat messages, source text for optional Groq detection, API key (BYOK) or the server-held Groq key (hosted free tier), model name | Governed by that provider's policy and, for hosted deployments, the host's policy. Tokens replace PII before chat sends, but the provider still sees context and token structure. The hosted free-tier Groq key never leaves the server. |
| Desktop model host | HTTPS requests for the 8 model files (path, size, hashes in `desktop/model-manifest.json`); no user data or identifiers | Downloaded once to app local data with resume + SHA-256 verification. The base URL is public and documented in the manifest / build variable. |

## Export and redaction guarantees

- **PDF output is rebuilt image-only.** Each page is rendered to a canvas,
  redaction boxes are drawn onto the canvas, and a new PDF is assembled from the
  resulting JPEGs (`web/src/lib/document-render.ts`, `assembleRedactedPdf`). The
  original content streams, hidden text, annotations, attachments, embedded files
  and metadata are never copied. Info fields are reset (empty title/author/
  subject/keywords, `Kryptos` creator); pdf-lib stamps its own producer string.
- **Image output is re-encoded from a fresh canvas.** PNG export (and the JPEG
  pages inside the rebuilt PDF) is encoded from pixel data, so source EXIF/XMP/GPS
  metadata is not carried over. Web canvases emit no EXIF.
- **OCR text redaction uses word boxes.** OCR words have normalized page boxes;
  detected spans are mapped through character offsets to boxes
  (`web/src/lib/page-text.ts`, `web/src/lib/document-detect.ts`) and covered with
  opaque patches plus the replacement token.
- **Faces and manual boxes are rendered into the same pass** for image and PDF
  documents (`web/src/lib/document-image.ts`, `web/src/lib/pdf-pipeline.ts`,
  `web/src/lib/document-render.ts`). Each PDF page is rasterized once during
  analysis for local MediaPipe face detection, and the detected regions are
  covered in both review and export. Face detection is best-effort and never
  blocks OCR/export; manual boxes let the reviewer cover anything missed on
  single-image documents (PDF manual boxes are not offered).

## Threats and mitigations

| Threat | Mitigation | Residual risk / limitation |
| --- | --- | --- |
| Provider receives PII in chat | Text/attachments are masked with stable tokens before `buildWire`; a missing/empty `masked` copy never falls back to raw content (`web/src/lib/chat-wire.ts`); reply audit scans tokens | Detection is not perfect; user must review previews. Repeated values share tokens (pseudonymization, not full anonymity). Context can still re-identify someone. |
| Provider receives PII through Groq detection | Off by default; explicit key + toggle; source text is the point of that opt-in; long documents skipped in combined mode; Pure LLM mode sends only to Groq and never falls back to rules | When enabled, the document text intentionally leaves the machine to Groq (through the relay). Pure LLM mode removes the local regex/checksum safety net, so review its findings before export. |
| Hidden PDF text / metadata / annotations / attachments leak | Output is raster-only, rebuilt from scratch; sentinel tests inspect raw bytes and parsed metadata | Redaction only covers reviewed/detected regions; missed PII or missed faces remain visible in the raster. PDF manual boxes are not offered per page. |
| Source EXIF/GPS leaks in images | Canvas re-encode drops source metadata; tests cover rendered-output drawing and PDF assembly | Downstream tools can add their own metadata after export. |
| Raw values in local storage / ledger / OCR cache | Originals opt-in only; history sanitizer strips values/text; ledger capped and deduped; cache accepts model URLs only | `kryptos-vault` still stores API keys and chat/ledger originals in plain browser storage. Anyone with local profile access, an extension, or XSS on the origin can read them. Use a dedicated browser profile and clear site data when done. |
| Error logs / validation responses echo document text | FastAPI validation handler strips `input`/`ctx`/`url`; no service logging of text; relay errors are readable summaries | Upstream providers may echo content in their own errors; the relay surfaces sanitized/readable error text, but users should not paste raw error payloads publicly. Hosting access logs may retain metadata. |
| Service reachable from another origin/process | Binds `127.0.0.1`, CORS allow-list from `KRYPTOS_ORIGINS` (defaults to localhost:3000) | Other local processes can still reach loopback; there is no authentication on the service. Do not bind to `0.0.0.0` on shared networks. |
| Relay host or network sees request | TLS to relay/provider; run locally or use Kryptos Local for strict local-only operation | A hosted deployment's relay runtime handles the masked payload and user API key. There is no end-to-end encryption between browser and provider. |
| Hosted free tier abused by clearing cookies / rotating IPs | Signed `httpOnly` device cookie plus a per-IP ceiling (4 devices × daily allowance, hashed IP) enforced in Redis; run passes are signed, short-lived and bound to device/kind/day; failed or empty upstream calls are refunded at most once per nonce | A distributed set of IPs can still spend more; `GROQ_API_KEY` should be budget-capped/rate-limited at the Groq project level and the free allowances (`FREE_PER_DAY`, `IP_DEVICE_CAP`) tuned there if needed. |
| Desktop sidecars reached by another local process or website | Sidecars bind `127.0.0.1`, CORS allows only Tauri/localhost origins (`KRYPTOS_ORIGINS`), and the shell stops sidecars on exit while each sidecar watches `KRYPTOS_PARENT_PID` | Any local process can still open a loopback connection (there is no per-request authentication); the origin check only protects against browser pages. |
| Stale/deleted data persists | History retention pruning, per-document delete, ledger cap/eviction, clear site data | IndexedDB/localStorage/cache deletion is managed by the browser; forensic recovery or backups are outside the app's control. |

## Verification

Synthetic sentinel fixtures live in `tests/fixtures/sentinel/` (fake name, email,
phone, IBAN, card, ICE, SSN, money and address; regenerate with
`python tests/fixtures/sentinel/generate.py`). They include:

- `sentinel_note.txt` — plain text used for masking/provider checks.
- `sentinel_leaky.pdf` — deliberately leaky PDF with invisible text under a black
  box, metadata, an annotation and an embedded attachment carrying sentinels.
- `sentinel_scan.jpg` — synthetic scan whose EXIF contains sentinels.
- `blank_page.jpg` — neutral raster for PDF assembly tests.

Run the checks locally:

```bash
# Browser unit + sentinel leak suite (includes PDF assembly, renderer, ledger, cache, history)
cd web
npm run test
npm run typecheck && npm run lint && npm run build

# Python service/engine tests and the Python sentinel suite
cd ..
python -m pytest tests/test_privacy.py tests/test_service.py
python -m pytest
python -m ruff check src tests
```

`web/src/lib/privacy.test.ts` fails if a sentinel appears in masked text, an
outbound provider payload, OCR-matched text, a token ledger, the model cache, an
assembled PDF's raw bytes/metadata, or rendered token/box drawing. It also verifies
history sanitization strips values/page text unless opted in and that the ledger
and cache stay bounded. `tests/test_privacy.py` verifies the local service masks
sentinels, never echoes rejected input in validation responses, does not log
document text, and that the shared leaky fixture actually trips text/metadata/
annotation/attachment/EXIF surfaces. CI runs the web checks, the dedicated
privacy tests and the Python test suite (`.github/workflows/ci.yml`).

## Known limitations

- PII detection is heuristic + model-based; review previews before export or
  sending. Manual boxes cover what automated detection misses on images.
- Face detection on PDFs runs best-effort on each rendered page; faces that are
  too small, occluded or missed by the model stay in the raster, and manual boxes
  are only offered on single-image documents. Review PDF pages visually before
  export.
- The Python local model and Tesseract/MediaPipe assets are downloaded separately;
  the first run needs network access unless those caches exist.
- The HTML-to-PDF/selectable-text output is intentionally not shipped yet; see
  `docs/SPIKE_TEXT_PDF.md` for the spike and fallback decision.
