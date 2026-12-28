// Apply the existing text detection pipeline to an analyzed document.
//
// Detection runs page by page (so Groq/local limits stay per page and page
// boundaries are preserved), while the token ledger is shared across pages so
// the same value gets one stable token. Each hit is mapped back to normalized
// page boxes through the page text map.

import {
  anonymize,
  applySelection,
  type Hit,
  type HitSource,
  type NerSpan,
} from "@/lib/anonymize";
import type { DocumentEntity, EntityOccurrence } from "@/lib/document-model";
import { detectPii, type GroqConfig } from "@/lib/detect";
import { rectsForRange, type PageTextMap } from "@/lib/page-text";
import type { AnalyzedDocument } from "@/lib/pdf-pipeline";

export type AnonymizeDocumentOptions = {
  strict?: boolean;
  threshold?: number;
  groq?: GroqConfig | null;
  /** Pure-LLM mode: Groq only, skipping the local model, rules and glossary. */
  groqOnly?: boolean;
  /** Use the metered hosted detector when no BYOK Groq key is configured. */
  hosted?: boolean;
  /** Hosted spans already fetched for the whole document, keyed by page index. */
  hostedSpans?: NerSpan[][];
  signal?: AbortSignal;
  disabled?: string[];
  prior?: Hit[];
  /** Values kept before; skipped so deterministic false positives stay in clear. */
  suppressed?: string[];
  onProgress?: (progress: { page: number; pages: number; stage: "detecting" | "mapping" }) => void;
};

export type AnonymizedDocument = {
  entities: DocumentEntity[];
  /** Masked page copy (all hits enabled). */
  pageOutputs: string[];
  /** Per-page hits actually present in the page copy. */
  pageHits: Hit[];
  hits: Hit[];
};

function occurrencesForHit(
  pageIndex: number,
  pageText: string,
  map: PageTextMap,
  hit: Hit,
  disabled: Set<string>,
): EntityOccurrence[] {
  const occurrences: EntityOccurrence[] = [];
  const needle = hit.value;
  if (!needle) return occurrences;
  let cursor = 0;
  let count = 0;
  while (cursor <= pageText.length) {
    const at = pageText.indexOf(needle, cursor);
    if (at < 0) break;
    const rects = rectsForRange(map, at, at + needle.length);
    occurrences.push({
      id: `${hit.token}-${pageIndex + 1}-${count + 1}`,
      page: pageIndex,
      rects,
      enabled: !disabled.has(hit.token),
      source: hit.source as HitSource | undefined,
      score: hit.score,
    });
    count += 1;
    cursor = at + Math.max(1, needle.length);
  }
  return occurrences;
}

export async function anonymizeAnalyzedDocument(
  analysis: AnalyzedDocument,
  options: AnonymizeDocumentOptions = {},
): Promise<AnonymizedDocument> {
  const strict = options.strict ?? false;
  const threshold = options.threshold ?? 0.5;
  const disabled = new Set(options.disabled ?? []);
  let prior: Hit[] = [...(options.prior ?? [])];
  const entitiesByToken = new Map<string, DocumentEntity>();
  const pageOutputs: string[] = [];
  const allPageHits: Hit[] = [];
  const seenTokens = new Set<string>();

  for (const page of analysis.pages) {
    if (options.signal?.aborted) throw new DOMException("Cancelled.", "AbortError");
    const pageText = analysis.pageText[page.index] ?? "";
    const map = analysis.pageMaps[page.index] ?? { text: pageText, segments: [] };
    options.onProgress?.({
      page: page.index + 1,
      pages: analysis.pageCount,
      stage: "detecting",
    });

    const bundle = await detectPii(pageText, {
      threshold,
      groq: options.groq,
      groqOnly: options.groqOnly,
      hosted: options.hosted,
      hostedSpans: options.hostedSpans?.[page.index],
      signal: options.signal,
    });
    if (options.signal?.aborted) throw new DOMException("Cancelled.", "AbortError");

    options.onProgress?.({
      page: page.index + 1,
      pages: analysis.pageCount,
      stage: "mapping",
    });
    const result = anonymize(
      pageText,
      prior,
      strict,
      bundle.entities,
      options.suppressed ?? [],
      { rules: !options.groqOnly },
    );
    prior = result.hits;
    // Keep only hits whose token appears in this page's copy and whose value
    // actually occurs in this page. This prevents stale ledger entries that
    // share a token number from being shown as if they were detected here.
    const pageHits = result.hits.filter(
      (hit) => result.text.includes(hit.token) && pageText.includes(hit.value),
    );
    pageOutputs.push(applySelection(result.text, pageHits, options.disabled ?? []));

    for (const hit of pageHits) {
      const occurrences = occurrencesForHit(page.index, pageText, map, hit, disabled);
      let entity = entitiesByToken.get(hit.token);
      if (!entity) {
        entity = {
          id: hit.token,
          token: hit.token,
          kind: hit.kind,
          value: hit.value,
          occurrences: [],
        };
        entitiesByToken.set(hit.token, entity);
      }
      entity.occurrences.push(...occurrences);
      if (!seenTokens.has(hit.token)) {
        seenTokens.add(hit.token);
        allPageHits.push(hit);
      }
    }
  }

  return {
    entities: [...entitiesByToken.values()],
    pageOutputs,
    pageHits: allPageHits,
    hits: prior,
  };
}
