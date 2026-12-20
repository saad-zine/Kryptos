// Review model for the Anonymize tab.
//
// Detection produces stable entities (one token per value) with one or more
// occurrences. The review UI can exclude a whole value or a single occurrence,
// and the projection below turns that selection into the exact copy that will
// be copied, downloaded or recorded. Keeping this pure makes stale-response and
// export behaviour easy to test without a browser.

import type { EntityKind, Hit, HitMatch } from "@/lib/anonymize";
import {
  buildDocumentEntities,
  type DocumentEntity,
  type EntityOccurrence,
} from "@/lib/document-model";

export const REVIEW_SOURCES = ["rule", "model", "groq", "other"] as const;
export type ReviewSource = (typeof REVIEW_SOURCES)[number];

export type ReviewOverrides = {
  /** Values excluded everywhere by default. */
  disabledTokens: string[];
  /** Per-occurrence exceptions: true re-enables, false excludes. */
  occurrenceOverrides: Record<string, boolean>;
};

export const EMPTY_OVERRIDES: ReviewOverrides = {
  disabledTokens: [],
  occurrenceOverrides: {},
};

export type ReviewOccurrence = {
  occurrenceId: string;
  token: string;
  value: string;
  kind: EntityKind;
  source: ReviewSource;
  score: number;
  index: number;
  page: number;
  enabled: boolean;
};

export type ReviewTextSegment = { type: "text"; text: string };
export type ReviewOccurrenceSegment = ReviewOccurrence & {
  type: "occurrence";
  display: string;
};
export type ReviewSegment = ReviewTextSegment | ReviewOccurrenceSegment;

export type ReviewPage = {
  index: number;
  source: string;
  output: string;
  sourceSegments: ReviewSegment[];
  outputSegments: ReviewSegment[];
  width?: number;
  height?: number;
};

export type ProjectedReview = {
  pages: ReviewPage[];
  /** Reviewed copy using tokens for enabled occurrences and values for excluded ones. */
  text: string;
  enabledValues: number;
  totalValues: number;
  enabledOccurrences: number;
  totalOccurrences: number;
};

export type ReviewExportState = {
  canExport: boolean;
  reason: string;
  reviewedText: string;
  enabledEntities: DocumentEntity[];
  filename: string;
};

export function sourceOfEntity(entity: DocumentEntity): ReviewSource {
  const source = entity.occurrences[0]?.source;
  if (source === "groq") return "groq";
  if (source === "model") return "model";
  if (source === "regex") return "rule";
  if (source === "ocr" || source === "embedded" || source === "manual") return "other";
  return "rule";
}

export function occurrenceEnabled(
  entity: DocumentEntity,
  occurrence: EntityOccurrence,
  overrides: ReviewOverrides,
): boolean {
  if (!occurrence.enabled) return false;
  const exception = overrides.occurrenceOverrides[occurrence.id];
  if (exception !== undefined) return exception;
  return !overrides.disabledTokens.includes(entity.token);
}

export function occurrenceEnabledById(
  entity: DocumentEntity,
  occurrenceId: string,
  overrides: ReviewOverrides,
): boolean {
  const occurrence = entity.occurrences.find((item) => item.id === occurrenceId);
  return occurrence ? occurrenceEnabled(entity, occurrence, overrides) : false;
}

export function enabledCount(entity: DocumentEntity, overrides: ReviewOverrides): number {
  return entity.occurrences.filter((occurrence) => occurrenceEnabled(entity, occurrence, overrides))
    .length;
}

export function isEntityEnabled(entity: DocumentEntity, overrides: ReviewOverrides): boolean {
  return enabledCount(entity, overrides) > 0;
}

function cloneOverrides(overrides: ReviewOverrides): ReviewOverrides {
  return {
    disabledTokens: [...overrides.disabledTokens],
    occurrenceOverrides: { ...overrides.occurrenceOverrides },
  };
}

export function setEntityEnabled(
  overrides: ReviewOverrides,
  entity: DocumentEntity,
  enabled: boolean,
): ReviewOverrides {
  const next = cloneOverrides(overrides);
  next.disabledTokens = next.disabledTokens.filter((token) => token !== entity.token);
  for (const occurrence of entity.occurrences) delete next.occurrenceOverrides[occurrence.id];
  if (!enabled) next.disabledTokens.push(entity.token);
  return next;
}

export function toggleEntity(
  overrides: ReviewOverrides,
  entity: DocumentEntity,
): ReviewOverrides {
  const allEnabled = entity.occurrences.every((occurrence) =>
    occurrenceEnabled(entity, occurrence, overrides),
  );
  return setEntityEnabled(overrides, entity, !allEnabled);
}

export function setOccurrenceEnabled(
  overrides: ReviewOverrides,
  entity: DocumentEntity,
  occurrenceId: string,
  enabled: boolean,
): ReviewOverrides {
  const occurrence = entity.occurrences.find((item) => item.id === occurrenceId);
  if (!occurrence) return overrides;
  if (occurrenceEnabled(entity, occurrence, overrides) === enabled) return overrides;
  const next = cloneOverrides(overrides);
  next.occurrenceOverrides[occurrenceId] = enabled;
  return next;
}

export function toggleOccurrence(
  overrides: ReviewOverrides,
  entity: DocumentEntity,
  occurrenceId: string,
): ReviewOverrides {
  return setOccurrenceEnabled(
    overrides,
    entity,
    occurrenceId,
    !occurrenceEnabledById(entity, occurrenceId, overrides),
  );
}

/** Apply one bulk action to the currently filtered entities only. */
export function bulkSetEnabled(
  overrides: ReviewOverrides,
  entities: DocumentEntity[],
  enabled: boolean,
): ReviewOverrides {
  let next = overrides;
  for (const entity of entities) next = setEntityEnabled(next, entity, enabled);
  return next;
}

export function resetOverrides(): ReviewOverrides {
  return { disabledTokens: [], occurrenceOverrides: {} };
}

/** Entities with the reviewed occurrence flags applied for render/export. */
export function selectEntities(
  entities: DocumentEntity[],
  overrides: ReviewOverrides,
): DocumentEntity[] {
  return entities.map((entity) => ({
    ...entity,
    occurrences: entity.occurrences.map((occurrence) => ({
      ...occurrence,
      enabled: occurrenceEnabled(entity, occurrence, overrides),
    })),
  }));
}

/** Build review entities from exact text matches (no re-scanning the source). */
export function entitiesFromHits(
  hits: Hit[],
  matches: HitMatch[] = [],
  source = "",
): DocumentEntity[] {
  if (matches.length === 0) return source ? buildDocumentEntities(hits, source) : [];

  const byToken = new Map<string, DocumentEntity>();
  for (const hit of hits) {
    if (!hit.value || byToken.has(hit.token)) continue;
    byToken.set(hit.token, {
      id: hit.token,
      token: hit.token,
      kind: hit.kind,
      value: hit.value,
      occurrences: [],
    });
  }
  const counts = new Map<string, number>();
  for (const match of matches) {
    const entity = byToken.get(match.token);
    if (!entity) continue;
    const index = (counts.get(match.token) ?? 0) + 1;
    counts.set(match.token, index);
    entity.occurrences.push({
      id: `${match.token}-${index}`,
      page: 0,
      rects: [],
      enabled: true,
      source: match.source,
      score: match.score,
      start: match.start,
      end: match.end,
    });
  }
  return [...byToken.values()].filter((entity) => entity.occurrences.length > 0);
}

export function filterEntities(
  entities: DocumentEntity[],
  options: { kind?: EntityKind | "ALL"; source?: ReviewSource | "ALL"; query?: string } = {},
): DocumentEntity[] {
  const query = options.query?.trim().toLowerCase() ?? "";
  return entities.filter((entity) => {
    if (options.kind && options.kind !== "ALL" && entity.kind !== options.kind) return false;
    if (options.source && options.source !== "ALL" && sourceOfEntity(entity) !== options.source) {
      return false;
    }
    if (
      query &&
      !`${entity.value} ${entity.kind} ${sourceOfEntity(entity)} ${entity.token}`
        .toLowerCase()
        .includes(query)
    ) {
      return false;
    }
    return true;
  });
}

export function kindCounts(
  entities: DocumentEntity[],
): Array<{ kind: EntityKind; count: number }> {
  const counts = new Map<EntityKind, number>();
  for (const entity of entities) counts.set(entity.kind, (counts.get(entity.kind) ?? 0) + 1);
  return [...counts.entries()]
    .map(([kind, count]) => ({ kind, count }))
    .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));
}

export function sourceCounts(
  entities: DocumentEntity[],
): Array<{ source: ReviewSource; count: number }> {
  const counts = new Map<ReviewSource, number>();
  for (const entity of entities) {
    const source = sourceOfEntity(entity);
    counts.set(source, (counts.get(source) ?? 0) + 1);
  }
  return REVIEW_SOURCES.filter((source) => counts.has(source)).map((source) => ({
    source,
    count: counts.get(source) ?? 0,
  }));
}

type LocatedOccurrence = {
  entity: DocumentEntity;
  occurrence: EntityOccurrence;
  start: number;
  end: number;
  index: number;
};

function locatePageOccurrences(
  pageIndex: number,
  text: string,
  entities: DocumentEntity[],
): LocatedOccurrence[] {
  const cursors = new Map<string, number>();
  const located: LocatedOccurrence[] = [];
  for (const entity of entities) {
    let index = 0;
    for (const occurrence of entity.occurrences) {
      if (occurrence.page !== pageIndex) continue;
      index += 1;
      let start = occurrence.start;
      let end = occurrence.end;
      if (
        start === undefined ||
        end === undefined ||
        start < 0 ||
        end <= start ||
        end > text.length
      ) {
        const key = `${entity.token}:${entity.value}`;
        const from = cursors.get(key) ?? 0;
        const found = text.indexOf(entity.value, from);
        if (found < 0) continue;
        start = found;
        end = found + entity.value.length;
        cursors.set(key, end);
      }
      if (text.slice(start, end) !== entity.value) continue;
      located.push({ entity, occurrence, start, end, index });
    }
  }
  return located.sort((a, b) => a.start - b.start || a.end - b.end);
}

function projectPage(
  pageIndex: number,
  text: string,
  entities: DocumentEntity[],
  overrides: ReviewOverrides,
): { page: ReviewPage; enabled: number; total: number; enabledTokens: Set<string> } {
  const located = locatePageOccurrences(pageIndex, text, entities);
  const sourceSegments: ReviewSegment[] = [];
  const outputSegments: ReviewSegment[] = [];
  let cursor = 0;
  let output = "";
  let enabled = 0;
  let total = 0;
  const enabledTokens = new Set<string>();

  const push = (chunk: string) => {
    if (!chunk) return;
    sourceSegments.push({ type: "text", text: chunk });
    outputSegments.push({ type: "text", text: chunk });
    output += chunk;
  };

  for (const item of located) {
    if (item.start < cursor) continue;
    const on = occurrenceEnabled(item.entity, item.occurrence, overrides);
    const display = on ? item.entity.token : item.entity.value;
    push(text.slice(cursor, item.start));
    const segment: ReviewOccurrenceSegment = {
      type: "occurrence",
      occurrenceId: item.occurrence.id,
      token: item.entity.token,
      value: item.entity.value,
      kind: item.entity.kind,
      source: sourceOfEntity(item.entity),
      score: item.occurrence.score ?? 0,
      index: item.index,
      page: pageIndex,
      enabled: on,
      display,
    };
    sourceSegments.push({ ...segment });
    outputSegments.push(segment);
    output += display;
    cursor = item.end;
    total += 1;
    if (on) {
      enabled += 1;
      enabledTokens.add(item.entity.token);
    }
  }
  push(text.slice(cursor));

  return {
    page: { index: pageIndex, source: text, output, sourceSegments, outputSegments },
    enabled,
    total,
    enabledTokens,
  };
}

export function projectReview(
  pages: Array<{ index: number; text: string; width?: number; height?: number }>,
  entities: DocumentEntity[],
  overrides: ReviewOverrides,
): ProjectedReview {
  const projected: ReviewPage[] = [];
  let enabledOccurrences = 0;
  let totalOccurrences = 0;
  const enabledTokens = new Set<string>();
  for (const page of pages) {
    const result = projectPage(page.index, page.text, entities, overrides);
    projected.push({ ...result.page, width: page.width, height: page.height });
    enabledOccurrences += result.enabled;
    totalOccurrences += result.total;
    for (const token of result.enabledTokens) enabledTokens.add(token);
  }
  return {
    pages: projected,
    text: projected.map((page) => page.output).join("\n\n"),
    enabledValues: enabledTokens.size,
    totalValues: entities.length,
    enabledOccurrences,
    totalOccurrences,
  };
}

export function buildExportState(input: {
  source: string;
  analyzedSource: string;
  reviewedText: string;
  entities: DocumentEntity[];
  overrides: ReviewOverrides;
  showOriginals: boolean;
  analyzing: boolean;
  fileName?: string;
}): ReviewExportState {
  const rawName = input.fileName?.trim() ?? "";
  const base = rawName.replace(/\.[^./\\]+$/, "");
  const filename = base ? `${base}.anonymized.txt` : "anonymized.txt";
  const enabledEntities = input.entities.filter((entity) =>
    isEntityEnabled(entity, input.overrides),
  );
  const reason = !input.analyzedSource.trim()
    ? "Run analysis first."
    : input.analyzing
      ? "Analysis is still running."
      : input.showOriginals
        ? "Originals are shown — review only."
        : input.source !== input.analyzedSource
          ? "Source changed — re-run analysis."
          : !input.reviewedText
            ? "There is no reviewed copy to export."
            : "";
  return {
    canExport: reason === "",
    reason,
    reviewedText: input.reviewedText,
    enabledEntities,
    filename,
  };
}
