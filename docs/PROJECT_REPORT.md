# Kryptos — Project Report (CV source of truth)

**Date:** November 2026 · **Repository:** `https://github.com/Seddzz/Nemo` · **Status:** implemented, benchmarked and verified end-to-end with a live model API key.

This document is the single source for CV wording. It separates what is built and measured from what is commercial design, so the claims stay strong **and** defensible. Technical methodology and raw numbers are in [docs/model-card.md](model-card.md).

---

## 1. CV-ready summary (copy as-is)

> **Kryptos — full-stack privacy infrastructure for AI chat (personal project).** Built an end-to-end application that detects and masks personal data in text, PDFs and images *before* those inputs reach a third-party AI model, then restores the original values locally in the reply. Architected a React 19 / TypeScript / Vite front end, a FastAPI + PyTorch inference service, and a fine-tuned 1.4B-parameter multilingual token-classification model served on a local GPU. Designed a product-led funnel (landing → "How it works" → anonymize → BYOK chat → privacy dashboard) and a two-tier commercial model: a free local tier and a paid "Full Access" workspace with Stripe checkout. Delivered measurable model improvements — **micro F1 0.622 → 0.903** on an out-of-vocabulary Moroccan PII benchmark (precision 0.551 → 0.861, recall 0.714 → 0.949) — with 676 ms p50 latency on short inputs and 2.7 GB peak VRAM on a GTX 1650 Ti. Validated the complete pipeline with a real Groq API call on a Moroccan patient PDF: 21 entities detected, 27 tokens masked, and a live reply that referenced only the protected tokens (`anonymization audit · 17 protected entities`).

**Suggested 3–4 CV bullets:**

- Built a **full-stack local-first privacy product**: React/TypeScript web app, FastAPI model service, browser-side OCR and face blur, and a provider-agnostic streaming chat relay (OpenAI, Anthropic, Gemini, Groq, xAI, OpenAI-compatible).
- Fine-tuned a **1.4B-parameter PII token classifier** on a 6,000-example Moroccan French / Darija / Arabic corpus; raised out-of-vocabulary micro F1 from **0.622 to 0.903** with only **139,097 trainable parameters** (0.01% of the model).
- Engineered the **anonymization pipeline** end to end: model spans + deterministic rules, confidence thresholding, a stop-word guard with zero measured accuracy cost, staged progress trace, reply audit, green protected-span highlighting and a local "show originals" toggle.
- Defined the **go-to-market and monetization strategy**: privacy-first positioning, product-led onboarding, and a free-local vs paid-online tier model (£100/month Full Access workspace, Stripe checkout UX).

---

## 2. What was built — full-stack architecture

| Layer | Implementation | Evidence in repo |
|---|---|---|
| Web client | React 19, TypeScript, Vite 8, TanStack Router/Start, Zustand, Tailwind 4, Motion, Recharts, Zod | `web/package.json`, `web/src/routes/`, `web/src/components/` |
| Privacy engine (browser) | Text/PDF extraction (`pdfjs-dist`), OCR (`tesseract.js`), face detection and blur (`@mediapipe/tasks-vision`), local vault in `localStorage`, restore of tokens to originals | `web/src/lib/files.ts`, `ocr.ts`, `anonymize.ts`, `store.ts`, `web/src/routes/blur.tsx` |
| Chat relay | Server function relays streaming chat to 5 named providers plus any OpenAI-compatible `baseUrl`; BYOK; 25 s abort timeout; system prompt instructing the model never to guess token values | `web/src/lib/relay.ts`, `relay-provider.ts`, `relay-stream.ts`, `models.ts` |
| Model service | Python 3 + FastAPI + Uvicorn; `/health`, `/detect`, `/anonymize`; CORS for the local app; device and timing in every response; clean regex fallback when offline | `src/anonymizer/service.py`, `src/anonymizer/detectors/ner.py` |
| ML training / evaluation | PyTorch + Transformers + safetensors; head-only fine-tune, corpus tooling, evaluation, guard cost, latency benchmark | `training/*.py`, `training/results_v2.json`, `training/bench.json` |
| Tests & quality | 9 service tests with a fake detector; `npm run typecheck`, `npm run lint`, `npm run build` all green | `tests/test_service.py`, `tests/mock_llm.py` |

**Product surfaces shipped:** Home/command centre, Anonymize, Chat, Face blur, Dashboard (local activity + entity ledger), Settings (per-provider keys), and a "How it works" explainer with a before/after document inspector and flow canvas.

---

## 3. Product and UX decisions

- **Local-first by design.** The original values never leave the machine. Only the tokenized copy is relayed to the user's own model key; originals are restored locally after the response.
- **Explainable anonymization.** The Anonymize tab reports the model name, device, detection time, span count, confidence per entity, and an adjustable threshold. Entity chips show source (`model` vs `regex`) and score.
- **Staged chat pipeline.** When anonymization is active, the message visibly moves through `Reading input → Scanning PII with the fine-tuned model → Replacing values with tokens → Sending to <model>`, then ends when the reply arrives. No staged trace when the feature is off.
- **Reply audit and green spans.** Every reply is scanned for tokens it referenced and for invented tokens, with a line such as `anonymization audit · 17 protected entities · 1 invented token`. Protected tokens (or restored values) are highlighted green; **Originals** toggles between token view and local restored view.
- **Graceful degradation.** If the local service is down, the app falls back to deterministic regex rules and labels the status `regex fallback`; the chat still works.
- **Provider-agnostic BYOK.** Five named providers plus a generic "Compatible" option, because the `openai` provider ignores a custom `baseUrl`; this was found and fixed during integration testing.

---

## 4. Machine learning work and measured results

**Model.** `OpenAIPrivacyFilterForTokenClassification`, 8 layers, hidden size 640, 217 BIOES labels, ~1.40 B parameters. The backbone was frozen and only the `score` classification head was trained — **139,097 parameters (0.01%)** — so inference fits in 4 GB VRAM (peak **2,726.7 MB** on a GTX 1650 Ti). The full model would not fit for a full fine-tune on that GPU; this was an explicit hardware-driven design choice.

**Data.** A 6,000-example Moroccan PII corpus with exact character offsets, covering FIRSTNAME, LASTNAME, CITY, STREET, BUILDINGNUMBER, ZIPCODE, PHONE, EMAIL, SSN (CIN), DATEOFBIRTH, BANKACCOUNT, IBAN and ORGANIZATION across Moroccan French, Darija and Arabic forms; split 5,100 / 300 / 600. Generalisation was measured on a separate **27-example, 98-span hand-written, out-of-vocabulary set** (zero overlap with the training vocabulary).

### Headline scores (exact span + label match, threshold 0.5)

| Evaluation set | Precision | Recall | Micro F1 |
|---|---|---|---|
| Base `privacy-filter-multilingual-v2`, out-of-vocabulary | 0.551 | 0.714 | **0.622** |
| Fine-tuned v2, out-of-vocabulary | 0.861 | 0.949 | **0.903** |
| Fine-tuned v2, in-distribution sanity check | 0.997 | 0.998 | 0.998 |

> Quote **0.903** as the real-world number. The 0.998 figure is an in-distribution sanity check and should not be presented as generalisation.

**Largest measured label gains (out-of-vocabulary):** BANKACCOUNT 0.000 → 1.000, SSN 0.500 → 1.000, STREET 0.526 → 0.857, LASTNAME 0.667 → 0.919, CITY 0.621 → 0.765. Fine-tuned macro F1 **0.879**; FIRSTNAME 0.974, PHONE / EMAIL / DATE / BANKACCOUNT / IBAN 1.000. Weakest: CITY 0.765, STREET 0.857; ORGANIZATION has n=1 so its 0.000 is not meaningful.

### Latency (GTX 1650 Ti, 10 runs after warm-up)

| Input | Direct p50 / p95 | HTTP p50 / p95 | Chars/s (direct) |
|---|---|---|---|
| 80 chars | 676 / 714 ms | 717 / 732 ms | 118 |
| 1,200 chars | 1,206 / 1,268 ms | 1,275 / 1,697 ms | 995 |
| 6,000 chars | 2,434 / 2,541 ms | 2,514 / 2,616 ms | 2,465 |

HTTP (JSON + loopback) adds ~40–80 ms. Throughput rises with length because chunking amortises fixed per-call cost.

---

## 5. Improvements delivered during integration

Measured or code-verified changes, not aspirations:

1. **Precision/recall uplift** — 0.622 → 0.903 micro F1 on out-of-vocabulary text (see above).
2. **Stop-word guard** — drops single-token function words (`Peux`, `Card`) mis-tagged as names or places. Cost measured on the benchmark: **0 spans removed, F1 unchanged at 0.903** (`training/eval_guard.py`).
3. **Span-precedence fix** — a live PDF test exposed partial bank-account digits escaping because a fixed-shape CARD regex matched inside a full model span. Changed the resolver so the **longest overlapping span wins**; re-test showed `Compte bancaire : [[BANK_1]] IBAN : [[IBAN_1]]` with no fragments.
4. **Observer UX** — model/device/threshold/score UI, staged chat trace, reply audit, green protected spans, local originals toggle.
5. **Reliability** — service health check, offline cooldown, regex fallback, correct device reporting, provider `baseUrl` compatibility.
6. **Verification** — real Groq call on a generated Moroccan patient PDF produced a live summary that used only tokens; the run was checked end to end in the app.

---

## 6. Go-to-market / marketing strategy (designed and surfaced in-product)

- **Positioning:** *"Keep the context. Protect the details."* Privacy-first, local-first AI chat and document handling for people who share sensitive material. The differentiator is that detection happens on the user's machine and the model sees tokens, not originals.
- **Target segments:** developers and power users bringing their own model keys; privacy-conscious professionals handling Moroccan French/Arabic records (health, legal, admin); teams that cannot send raw PII to cloud AI.
- **Product-led funnel, implemented:** Home command centre with four entry points → **How it works** explainer with interactive before/after document → **Anonymize** for a first quick win → **Chat** with BYOK for the habit → **Dashboard** showing documents, entities and messages routed → **Full Access** upgrade modal.
- **Trust assets:** public benchmark and model card, raw JSON results, reproducible scripts, and an explicit "what the model sees" trace in chat. Trust is the marketing message, not a separate campaign.
- **Distribution plan (proposed):** open-source GitHub repository and README, technical write-up/model card, and demos to local developer/privacy communities. No paid acquisition is assumed.
- **In-product activation metrics:** documents processed, entities held and messages routed are counted locally and shown on Home and the Dashboard, making the value visible after the first session.

---

## 7. Monetization — local vs online (designed)

| | **Local / Free** | **Full Access / Online (paid)** |
|---|---|---|
| PII detection | Local model or regex fallback, on-device | Same engine plus full control over which entities are masked and custom masks |
| Model access | BYOK, any supported provider | BYOK across OpenAI, Anthropic, Gemini, Groq, xAI and compatible endpoints |
| Usage | Unlimited local passes | Unlimited local passes and vault sync |
| Data handling | Originals stay local; zero retention | Zero data retention, private local storage |
| Price | Free | **£100 / month**, cancel anytime |
| Checkout | Not required | "Upgrade via Stripe" CTA in the Full Access modal (`web/src/components/full-access-modal.tsx`) |

**Status to state honestly:** the pricing UX and Stripe checkout flow are implemented and wired to a **test checkout URL**; production billing credentials are not configured. Describe it as "designed payment flow with Stripe checkout integration", not as live revenue.

---

## 8. Validation evidence (for the other agent)

- **Live API test:** Groq `openai/gpt-oss-120b`, PDF `fiche_patient.pdf` (Moroccan patient record with hand-written PII). Trace: `Reading input · 595 chars · 1 file → Scanning PII · 21 entities → Replacing values · 27 tokens → Sending to openai/gpt-oss-120b`; live reply used only tokens; `anonymization audit · 17 protected entities`.
- **Anonymize tab on the same PDF:** `20 model spans · 26 protected · 2487 ms · cuda`; model_v2 badge; show-originals restores values locally.
- **Raw results:** `training/results_v2.json`, `training/results_guard.json`, `training/bench.json`.
- **Commands:** `python -m training.evaluate_final`, `python -m training.eval_guard`, `python -m training.bench`, `python -m pytest tests/test_service.py -q` → `9 passed`; `npm run typecheck && npm run lint && npm run build` → clean.
- **Source of truth for technical detail:** [docs/model-card.md](model-card.md).

---

## 9. Wording guidance — safe vs overclaimed

| Use | Avoid |
|---|---|
| "Fine-tuned on a 6,000-example Moroccan PII corpus" | "Trained on real patient records" |
| "Micro F1 0.903 on an out-of-vocabulary benchmark" | "99.8% accurate in production" (that is the in-distribution figure) |
| "Designed local-free and paid online tiers with Stripe checkout UX" | "Live subscription revenue" |
| "Local-first: originals are restored on-device; the model receives tokens" | "100% privacy guaranteed / no PII ever processed" |
| "Head-only fine-tune of 139k parameters on a frozen 1.4B backbone" | "Trained a 1.4B model from scratch" |

**Known limitations to keep if asked:** recall is ~0.949, so not every span is caught; CITY and STREET are the weakest labels; ORGANIZATION has one hand-written example; out-of-domain English text produces some false positives; the in-distribution score is inflated. These are documented in the model card and are why the product exposes a threshold and a human-review preview.
