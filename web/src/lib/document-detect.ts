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
} from "@/lib/anonymize";
import type {
  DocumentEntity,
  EntityOccurrence,
  Rect,
} from "@/lib/document-model";
import { detectPii, type GroqConfig } from "@/lib/detect";
import type { AnalyzedDocument, PageTextMap } from "@/lib/pdf-pipeline";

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
};

function probabilityRect(rect: Rect, from: number, to: number, total: number): Rect {
  const span = Math.max(1, total);
  const a = Math.max(0, Math.min(1, from / span));
  const b = Math.max(a, Math.min(1, to / span));
  return {
    x: rect.x + rect.width * a,
    y: rect.y,
    width: Math.max(0, rect.width * (b - a)),
    height: rect.height,
  };
}

type CharMetrics = { cumulative: number[]; total: number };
const metricsCache = new Map<string, CharMetrics | null>();
let measureContext: CanvasRenderingContext2D | null | undefined;

function measureCharMetrics(text: string, height: number): CharMetrics | null {
  if (typeof document === "undefined") return null;
  const key = `${Math.round(height * 1000)}:${text}`;
  if (metricsCache.has(key)) return metricsCache.get(key) ?? null;
  if (measureContext === undefined) {
    try {
      measureContext = document.createElement("canvas").getContext("2d");
    } catch {
      measureContext = null;
    }
  }
  const ctx = measureContext;
  if (!ctx) {
    metricsCache.set(key, null);
    return null;
  }
  // Proportional glyph widths keep the redaction box aligned with the real
  // text even inside long PDF text runs. The scale is arbitrary; we normalize
  // widths to the span's actual page width.
  const fontPx = Math.max(1, height * 1000);
  ctx.font = `${fontPx}px sans-serif`;
  const cumulative = [0];
  let total = 0;
  for (const char of text) {
    total += ctx.measureText(char).width;
    cumulative.push(total);
  }
  if (total <= 0) {
    metricsCache.set(key, null);
    return null;
  }
  const metrics = { cumulative, total };
  metricsCache.set(key, metrics);
  return metrics;
}

function rectFromMetrics(rect: Rect, text: string, from: number, to: number): Rect {
  const metrics = measureCharMetrics(text, rect.height);
  if (!metrics) return probabilityRect(rect, from, to, text.length);
  const before = metrics.cumulative[Math.max(0, Math.min(text.length, from))];
  const through = metrics.cumulative[Math.max(0, Math.min(text.length, to))];
  const a = Math.max(0, Math.min(1, before / metrics.total));
  const b = Math.max(a, Math.min(1, through / metrics.total));
  return {
    x: rect.x + rect.width * a,
    y: rect.y,
    width: Math.max(0, rect.width * (b - a)),
    height: rect.height,
  };
}

/** Map a character range in a page's flat text to normalized page boxes. */
export function rectsForRange(map: PageTextMap, start: number, end: number): Rect[] {
  const rects: Rect[] = [];
  for (const segment of map.segments) {
    if (segment.end <= start || segment.start >= end) continue;
    const len = segment.end - segment.start;
    if (len <= 0) continue;
    const from = Math.max(start, segment.start) - segment.start;
    const to = Math.min(end, segment.end) - segment.start;
    const segmentText = map.text.slice(segment.start, segment.end);
    rects.push(rectFromMetrics(segment.rect, segmentText, from, to));
  }
  return rects;
}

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
      signal: options.signal,
    });
    if (options.signal?.aborted) throw new DOMException("Cancelled.", "AbortError");

    options.onProgress?.({
      page: page.index + 1,
      pages: analysis.pageCount,
      stage: "mapping",
    });
    const result = anonymize(pageText, prior, strict, bundle.entities);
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
