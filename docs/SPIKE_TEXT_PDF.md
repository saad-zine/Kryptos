# Spike report: text-preserving PDF output (#100)

**Status:** timeboxed spike complete. **Decision:** keep the browser-only,
image-only PDF path as the default and fallback. Do not add a text-preserving
PDF engine to the critical path yet.

The goal was to check whether a digital PDF can keep non-PII text
selectable/searchable while truly removing PII, instead of always rasterizing
pages. The spike ran against a synthetic one-page document containing visible
PII, hidden PII under a black box, dirty metadata, an annotation and an embedded
attachment. The prototype is isolated in `training/spike_text_pdf.py`; neither
the web app, the Python service nor CI imports that script. PyMuPDF itself is
included only in the Python `dev` extras so the privacy test can inspect the
synthetic fixture and the spike can run; it is never installed or shipped as an
application dependency.

## What was tested

Reproduce from the repository root with `pymupdf` and `pypdf` installed:

```bash
python training/spike_text_pdf.py
```

The script reads the synthetic sentinels in `tests/fixtures/sentinel/`, writes
the four PDFs below to `training/spike_text_out/` (gitignored), and writes the
measured results to `training/spike_text_pdf.json`.

| Variant | How it is built | Safe? | Non-PII text selectable? |
| --- | --- | --- | --- |
| `source_leaky.pdf` | Synthetic source with PII in text, hidden text, annotation, attachment, metadata | **No** — sentinels extract from every surface | Yes |
| `raster_image_only.pdf` | Render page pixels with PII covered, rebuild a fresh PDF with only the JPEG (same approach as the browser default) | Yes | **No** — 0 extracted characters |
| `hybrid_raster_plus_invisible_text.pdf` | Same redacted raster, then add a fresh invisible text layer containing **only reviewed non-PII spans** | Yes in this run | **Yes** — PyMuPDF and pypdf both extract all 3 non-PII needles |
| `native_text_rebuild.pdf` | Rebuild the page from scratch using only non-PII text spans and opaque boxes over PII; no raster or original objects | Yes in this run | **Yes** |

Synthetic test page: A4 (595 × 842 pt), raster scale 2 (about 144 DPI), JPEG
quality 80. Timings are one local run in Python 3.13 / PyMuPDF 2.1 and are only
indicative, not a benchmark.

| Variant | Size | Extracted chars | Non-PII needles (of 3) | Sentinel leak in any checked surface | Build / save |
| --- | ---: | ---: | ---: | --- | --- |
| Source (leaky) | 5,518 B | 433 | 3 | Yes: text, search, annotation, attachment, metadata, raw bytes | n/a / 2.90 ms |
| Browser-style raster-only | 59,962 B | 0 | 0 | No | 78.53 / 39.05 ms |
| Hybrid raster + invisible non-PII text | 61,798 B (+3.1% vs raster) | 153 | 3 | No | 83.25 / 1.25 ms |
| Native text rebuild | 4,444 B | 218 | 3 | No | 11.63 / 1.05 ms |

For every produced PDF the script checks:

- raw file bytes, PyMuPDF text extraction, pypdf text extraction, and
  `page.search_for()` for every sentinel;
- annotation text, embedded attachment contents, and document metadata;
- that no produced file has annotations or attachments, and that metadata is
  emptied (only fixed creator/producer values remain);
- that the non-PII needles are present in the extracted text.

The source fixture leaks sentinels from every surface above, so the checks are
not vacuous. In particular, drawing a black rectangle over existing PDF text
does not remove that text; redaction has to remove or replace the text objects.

## Engine options

| Option | License | Cost / footprint | Fit and findings |
| --- | --- | --- | --- |
| **Current browser path:** `pdfjs-dist` render + `pdf-lib` assemble | Apache-2.0 + MIT | Already in the app; no new dependency. Build output has a ~1.27 MB PDF.js worker chunk and route chunks; `pdfjs-dist` and `pdf-lib` are already lazy-loaded. | **Default/fallback.** Renders to canvas and creates a fresh image-only PDF. Never copies source content streams, fonts, annotations, attachments or metadata. No selectable text. |
| **PyMuPDF local sidecar** (prototyped) | Dual: **AGPL-3.0-or-later** or Artifex commercial license | ~104 MiB installed Python package (Windows, Python 3.13) plus a running local service; not currently a web/service dependency. | Proved both hybrid and native rebuild approaches on the synthetic page. Adds a Python/local-service dependency and license review. A hosted network service also needs AGPL/commercial analysis. |
| **MuPDF.js/WASM** (`mupdf`) | **AGPL-3.0-or-later** or Artifex commercial license | npm 1.28.6: ~14.3 MiB unpacked | Could keep processing in the browser, but AGPL/commercial licensing and bundle size need review; not prototyped in this timebox. No reason to prefer it over the current path without a corpus trial. |
| **PDFium/WASM** (e.g. `@hyzyla/pdfium`) | Wrapper MIT; PDFium is BSD-3-Clause (retain third-party notices) | npm 3.0.1: ~14.2 MiB unpacked | Permissive renderer candidate, but this timebox did not find a safe, high-level redaction/writer API. Modifying the original file risks leaving residual text streams or metadata; treat as a renderer only until a clean rebuild path is proven. |
| **pypdf** (used for verification) | BSD-3-Clause | ~3.1 MiB installed | Useful for independent text extraction and low-level checks. It has no renderer/layout engine, so it cannot preserve arbitrary PDF appearance by itself. |
| **`pdf-lib`** (current assembler) | MIT | Already present (~18.6 MiB unpacked package) | Good at assembling fresh PDFs from page images; it is not a PDF renderer or redactor and cannot safely rewrite arbitrary page content. |

## Text-extraction and fidelity findings

- **Raster-only** is the strongest privacy boundary: zero text objects, zero
  hidden text, no source metadata, annotations, attachments or fonts copied.
  The tradeoff is complete loss of selectability/searchability and reduced
  fidelity when zooming into rasterized pages. At 2× scale the synthetic page
  grew from 5.5 KB to about 60 KB.
- **Hybrid** keeps the same redacted pixels and adds a fresh layer containing
  only reviewed non-PII text. That layer was extracted identically by PyMuPDF
  and pypdf; no sentinel appeared in raw bytes, extracted text, search, metadata,
  annotation or attachment checks. Size grew only 3.1% on this page. However,
  the prototype placed text at synthetic baselines; arbitrary scanned or
  multi-font PDFs need word-position mapping and a per-page fallback when
  alignment is uncertain. Raster fidelity limits still apply, and the text layer
  itself is a new leak surface if a span is ever misclassified.
- **Native rebuild** produced the smallest file and was safe on this simple
  text-only page, but reconstructing arbitrary PDFs from extracted spans loses
  images, vector graphics, fonts, tables and layout. It is not a general
  redaction strategy.
- The current browser path remains the least risky option for real-world PDFs:
  a missed entity is a visible raster miss, whereas a text-preserving approach
  can additionally leak through a hidden text layer, font encoding or partial
  object removal.

## Recommendation and gates

1. **Ship v1 as image-only PDFs** (`web/src/lib/document-render.ts`,
   `assembleRedactedPdf` + `drawRedactedPage`). Keep raster export as the
   fallback whenever any richer engine is unavailable.
2. **Do not add PyMuPDF, MuPDF.js or another PDF writer to `web/package.json` or
   `src/anonymizer/service.py`** until the gates below pass. PyMuPDF stays a
   Python `dev`-only extra for fixture checks and this spike; the spike script is
   documentation/evidence only and is not run by CI.
3. If selectable PDF output becomes a priority, build an opt-in local sidecar
   prototype using the **hybrid** approach first (redacted raster plus a fresh
   non-PII-only text layer), with raster fallback per page. Before adoption:
   - resolve AGPL-3.0 vs commercial licensing (or prove a permissive WASM
     renderer/writer route);
   - validate layout, font and word-position fidelity on a real multilingual
     PDF/OCR corpus, not just generated text;
   - extend the sentinel leak suite to incremental saves, object streams, XMP,
     annotations, attachments, hidden text and extracted/searchable text on
     every produced page;
   - keep the browser-only raster path available offline and as the default
     when the sidecar is missing, unsigned, or unhealthy.

## LICENSE note

PyMuPDF reports `Dual Licensed - GNU AFFERO GPL 3.0 or Artifex Commercial
License`; `mupdf` npm reports `AGPL-3.0-or-later`. This report is not legal
advice. Any distribution or hosted-service use needs a license decision before
adoption.
