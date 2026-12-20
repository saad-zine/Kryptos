// Apply the existing text detection pipeline to an analyzed document.
//
// Detection runs page by page (so Groq/local limits stay per page and page
// boundaries are preserved), while the token ledger is shared across pages so
// the same value gets one stable token. Each detected span is mapped back to
// normalized page boxes through the page text map, and keeps its character
// range so the review UI can render a page-based side-by-side copy.

import {
  anonymize,
  applySelection,
  type Hit,
  type HitMatch,
} from "@/lib/anonymize";
import type { DocumentEntity, EntityOccurrence } from "@/lib/document-model";
import { detectPii, type DetectFailure, type GroqConfig } from "@/lib/detect";
import { rectsForRange, type PageTextMap } from "@/lib/page-text";
import type { AnalyzedDocument } from "@/lib/pdf-pipeline";

export type AnonymizeDocumentOptions = {
  strict?: boolean;
  threshold?: number;
  groq?: GroqConfig | null;
  signal?: AbortSignal;
  disabled?: string[];
  prior?: Hit[];
  onProgress?: (progress: { page: number; pages: number; stage: "detecting" | "mapping" }) => void;
};

export type AnonymizedDocument = {
  entities: DocumentEntity[];
  /** Masked page copy (all hits enabled). */
  pageOutputs: string[];
  /** Per-page hits actually present in the page copy. */
  pageHits: Hit[];
  hits: Hit[];
  /** Why the local model produced no spans, when it was unavailable. */
  localFailure?: DetectFailure;
  /** Why the opted-in Groq scan failed, when it did. */
  groqFailure?: string;
  /** Whether Groq was configured for this run. */
  groqConfigured?: boolean;
};

function hitForMatch(match: HitMatch, known: Map<string, Hit>): Hit {
  return (
    known.get(match.token) ?? {
      token: match.token,
      value: match.value,
      kind: match.kind,
      score: match.score,
      source: match.source,
    }
  );
}

function occurrencesForPage(
  pageIndex: number,
  map: PageTextMap,
  matches: HitMatch[],
  disabled: Set<string>,
  entity: DocumentEntity,
): EntityOccurrence[] {
  return matches.map((match) => {
    const onPage = entity.occurrences.filter((item) => item.page === pageIndex).length;
    return {
      id: `${match.token}-${pageIndex + 1}-${onPage + 1}`,
      page: pageIndex,
      rects: rectsForRange(map, match.start, match.end),
      enabled: !disabled.has(match.token),
      source: match.source,
      score: match.score,
      start: match.start,
      end: match.end,
    };
  });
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
  let localFailure: DetectFailure | undefined;
  let groqFailure: string | undefined;
  let groqConfigured = false;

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
      signal: options.signal,
    });
    if (options.signal?.aborted) throw new DOMException("Cancelled.", "AbortError");
    localFailure = localFailure ?? bundle.localFailure;
    groqFailure = groqFailure ?? bundle.groqFailure;
    groqConfigured = groqConfigured || Boolean(bundle.groqConfigured);

    options.onProgress?.({
      page: page.index + 1,
      pages: analysis.pageCount,
      stage: "mapping",
    });
    const result = anonymize(pageText, prior, strict, bundle.entities);
    prior = result.hits;
    const known = new Map(result.hits.map((hit) => [hit.token, hit]));
    const pageHits: Hit[] = [];

    for (const match of result.occurrences) {
      if (!match.value.trim()) continue;
      const hit = hitForMatch(match, known);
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
      const occurrences = occurrencesForPage(page.index, map, [match], disabled, entity);
      entity.occurrences.push(...occurrences);
      if (!pageHits.some((item) => item.token === hit.token)) pageHits.push(hit);
      if (!seenTokens.has(hit.token)) {
        seenTokens.add(hit.token);
        allPageHits.push(hit);
      }
    }

    // Keep the baseline page copy in the same shape as the old pipeline: only
    // spans that were actually detected on this page are replaced.
    pageOutputs.push(applySelection(result.text, pageHits, options.disabled ?? []));
  }

  return {
    entities: [...entitiesByToken.values()],
    pageOutputs,
    pageHits: allPageHits,
    hits: prior,
    localFailure,
    groqFailure,
    groqConfigured,
  };
}
