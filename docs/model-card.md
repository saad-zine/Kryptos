# Model card: Kryptos Moroccan PII detector (v2)

A token-classification model that finds personal data in Moroccan French, Darija
and Arabic text. It runs locally and serves the Anonymize tab and the chat
anonymization layer in Kryptos.

## Summary

| | |
|---|---|
| Base checkpoint | [`OpenMed/privacy-filter-multilingual-v2`](https://huggingface.co/OpenMed/privacy-filter-multilingual-v2) |
| Architecture | `OpenAIPrivacyFilterForTokenClassification`, 8 layers, hidden size 640 |
| Parameters | ~1.40 B total, **139,097 trained** (the `score` head only, 0.01%) |
| Trained weights | `training/model_v2` (2.8 GB, not committed) |
| Labels | 217 BIOES labels; 13 supported in the hand-written benchmark |
| Input | UTF-8 text, chunked at 512 tokens with 64-token stride |
| Output | Character spans + label + confidence |
| Runtime | Python 3, PyTorch, CUDA or CPU; served over HTTP on `127.0.0.1:8123` |
| Licence | Inherits the base checkpoint's licence |

The backbone was frozen and only the output head was trained. A full fine-tune
does not fit in the 4 GB of the GTX 1650 Ti used for training (peak inference
VRAM is already 2.7 GB). This is a deliberate constraint, not an oversight: it
keeps the model runnable on consumer hardware.

## Training data

Synthetic, generated with `training/gen_moroccan.py` from vocabularies and 14
sentence templates:

- 110 first names, 72 last names, 51 cities, 43 streets, 38 organisations.
- French, Moroccan Darija and Arabic surface forms.
- 6,000 examples → 5,100 train / 300 validation / 600 test, with exact
  character offsets for every span.

Training used the same generator for all three splits, so the test split is
**not** a measure of generalisation. The honest benchmark is the hand-written
set below.

`training/handwritten_eval.py` adds 27 hand-written examples with 98 spans whose
names, cities and streets never appear in the generator vocabulary
(`training/check_overlap.py` prints `overlap 0`).

## Results

Exact span + label match. Micro F1, threshold 0.5.

### Hand-written Moroccan set (out-of-vocabulary names and places)

| Model | Precision | Recall | Micro F1 |
|---|---|---|---|
| Base `privacy-filter-multilingual-v2` | 0.551 | 0.714 | **0.622** |
| Fine-tuned v2 | 0.861 | 0.949 | **0.903** |

Per label, fine-tuned v2 (macro F1 0.879):

| Label | F1 | Support |
|---|---|---|
| FIRSTNAME | 0.974 | 19 |
| LASTNAME | 0.919 | 18 |
| CITY | 0.765 | 15 |
| PHONE | 1.000 | 8 |
| BUILDINGNUMBER | 1.000 | 7 |
| STREET | 0.857 | 7 |
| EMAIL | 1.000 | 5 |
| SSN (CIN) | 1.000 | 5 |
| ZIPCODE | 0.909 | 5 |
| DATEOFBIRTH | 1.000 | 4 |
| BANKACCOUNT | 1.000 | 3 |
| IBAN | 1.000 | 1 |
| ORGANIZATION | 0.000 | 1 |

The same table for the base model shows where the fine-tune helps most:
BANKACCOUNT 0.000 → 1.000, SSN 0.500 → 1.000, STREET 0.526 → 0.857,
CITY 0.621 → 0.765, LASTNAME 0.667 → 0.919.

### Synthetic held-out split (same generator as training)

Fine-tuned v2: precision 0.997, recall 0.998, **F1 0.998** over 600 examples.
This number is inflated by construction. It is reported for completeness, not as
real-world accuracy.

### Guard filter

The head occasionally tags a sentence-initial verb or a capitalised common noun
as a person (`Peux`, `Card`). The service drops single-token matches from a
closed list of 102 French/English function words for person and location labels.
On the hand-written set the guard removes **0** spans and leaves micro F1 at
**0.903**, so the filter costs no measured accuracy. See
`training/eval_guard.py`.

## Latency

Measured with `training/bench.py` on the GTX 1650 Ti, 10 runs per length after a
warm-up. `direct` is in-process inference, `http` is a POST to the local service
(JSON + loopback included).

| Input | direct p50 | direct p95 | HTTP p50 | HTTP p95 | chars/s (direct) |
|---|---|---|---|---|---|
| 80 chars | 676 ms | 714 ms | 717 ms | 732 ms | 118 |
| 1,200 chars | 1,206 ms | 1,268 ms | 1,275 ms | 1,697 ms | 995 |
| 6,000 chars | 2,434 ms | 2,541 ms | 2,514 ms | 2,616 ms | 2,465 |

Peak VRAM: 2,727 MB. HTTP adds roughly 40–80 ms (5–7%) over in-process
inference. Throughput rises with length because chunking amortises the fixed
per-call cost.

## Limitations

- **Synthetic training data.** Vocabulary and template overlap inflate the
  synthetic number; the 0.903 hand-written score is the one to quote.
- **Frozen backbone.** Only 0.01% of parameters were trained, so the model
  inherits the base checkpoint's biases and can still miss unusual name shapes.
- **Weakest labels.** CITY (0.765) and STREET (0.857) suffer from boundary
  ambiguity. ORGANIZATION has a single hand-written example, so its 0.000 is not
  meaningful; on the synthetic split it reaches 0.966.
- **Out-of-domain text.** On English documents the head produces occasional
  false positives; the guard removes the common ones but is not a substitute for
  English-domain evaluation.
- **No Arabic-script benchmark.** Arabic is present in the generator, but the
  hand-written set is Latin-script only.
- **Recall is not 100%.** At threshold 0.5 the model misses about 5% of spans on
  the hand-written set. The UI exposes the threshold so operators can trade
  precision for recall.

## Running it

```bash
# 1. fine-tuned checkpoint must exist (training/model_v2)
python -m anonymizer.service            # http://127.0.0.1:8123

# 2. app
cd web && npm run dev                   # http://localhost:3000
```

The browser calls `/detect` for every input in the Anonymize tab and before each
chat message when anonymization is active. If the service is down the app falls
back to the built-in regex rules and says so in the UI.

## Reproduction

```bash
python -m training.gen_moroccan         # synthetic corpus
python -m training.train --epochs 3 --batch-size 2 --out training/model_v2
python -m training.evaluate_final       # results_v2.json
python -m training.bench                # bench.json (service stopped)
python -m training.eval_guard           # guard cost on the hand-written set
python -m tests.mock_llm --port 8199    # offline provider for UI checks
```

## Files

- `training/gen_moroccan.py` — synthetic data generator.
- `training/handwritten_eval.py` — 27-example out-of-vocabulary set.
- `training/train.py` — head-only fine-tune.
- `training/evaluate_final.py` — base vs v2 scoreboard.
- `training/bench.py` — latency and throughput.
- `training/eval_guard.py` — stop-word guard cost.
- `training/results_v2.json`, `training/bench.json` — raw measured output.
- `src/anonymizer/service.py` — HTTP service, masking, guard.
- `tests/test_service.py` — 9 service tests.
