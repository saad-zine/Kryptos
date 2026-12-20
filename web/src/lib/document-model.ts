// Shared document model for files uploaded to the Anonymize workspace.
//
// Pages keep geometry in normalized page coordinates (0..1), so the review UI,
// thumbnails and final PDF renderer can all reuse the same boxes at any scale.
// Entities are separate from occurrences: a value gets one stable token, and
// that token can appear on several pages or be toggled off per occurrence.

import type { EntityKind, Hit, HitSource } from "@/lib/anonymize";

export const DOCUMENT_SCHEMA_VERSION = 1;

export type Rect = {
  /** Normalized 0..1 page coordinates. */
  x: number;
  y: number;
  width: number;
  height: number;
};

export type TextSource = "embedded" | "ocr";

export type PageKind = "digital" | "scanned" | "image" | "mixed";

export type TextSpan = {
  text: string;
  rect: Rect;
  source: TextSource;
  confidence?: number;
};

export type ImageRegion = {
  id: string;
  rect: Rect;
  kind: "face" | "manual" | "image";
  label?: string;
  score?: number;
};

export type DocumentPage = {
  index: number;
  /** Page size in CSS pixels at viewport scale 1. */
  width: number;
  height: number;
  rotation?: 0 | 90 | 180 | 270;
  kind: PageKind;
  text: TextSpan[];
  images: ImageRegion[];
};

export type OccurrenceSource = HitSource | TextSource | "manual";

export type EntityOccurrence = {
  id: string;
  page: number;
  /** One box per line/word fragment; empty until the PDF analyzer fills them. */
  rects: Rect[];
  enabled: boolean;
  source?: OccurrenceSource;
  score?: number;
  /**
   * Character range in the page's flat review text. This keeps the
   * side-by-side review aligned with the exact detected span instead of
   * re-guessing occurrences from the value string.
   */
  start?: number;
  end?: number;
};

export type DocumentEntity = {
  id: string;
  token: string;
  kind: EntityKind;
  value: string;
  occurrences: EntityOccurrence[];
};

export type DocumentStatus = "processing" | "review" | "ready" | "error";

export type DocumentSourceKind = "text" | "image" | "pdf";

export type DocumentRecord = {
  id: string;
  name: string;
  mime: string;
  size: number;
  sourceKind: DocumentSourceKind;
  pageCount: number;
  createdAt: number;
  updatedAt: number;
  status: DocumentStatus;
  /** Whether the user opted in to retaining the original file/blob. */
  keepOriginal: boolean;
  /** True only when an original blob is actually stored. */
  originalRetained: boolean;
  hasOutput: boolean;
  outputMime?: string;
  /** Number of enabled entities (unique values), for list summaries. */
  entityCount: number;
  error?: string;
};

export type DocumentBlobKind = "original" | "output" | "thumbnail";

export type StoredBlob = {
  key: string;
  documentId: string;
  kind: DocumentBlobKind;
  blob: Blob;
  mime: string;
  size: number;
};

export type StoredPage = DocumentPage & { documentId: string };
export type StoredEntity = DocumentEntity & { documentId: string };

export type DocumentBundle = {
  record: DocumentRecord;
  pages: DocumentPage[];
  entities: DocumentEntity[];
  original?: Blob;
  output?: Blob;
  thumbnail?: Blob;
};

export function newDocumentId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `doc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function blobKey(documentId: string, kind: DocumentBlobKind): string {
  return `${documentId}:${kind}`;
}

export function clampRect(rect: Rect): Rect {
  const x = Math.min(1, Math.max(0, rect.x));
  const y = Math.min(1, Math.max(0, rect.y));
  return {
    x,
    y,
    width: Math.min(1 - x, Math.max(0, rect.width)),
    height: Math.min(1 - y, Math.max(0, rect.height)),
  };
}

/**
 * Turn text-pipeline hits into document entities and one occurrence per match.
 * This is the bridge used while the PDF analyzer is still being built.
 */
export function buildDocumentEntities(
  hits: Hit[],
  source: string,
  disabled: string[] = [],
): DocumentEntity[] {
  const off = new Set(disabled);
  const entities: DocumentEntity[] = [];
  for (const hit of hits) {
    if (!hit.value) continue;
    const occurrences: EntityOccurrence[] = [];
    let cursor = 0;
    while (cursor <= source.length) {
      const at = source.indexOf(hit.value, cursor);
      if (at < 0) break;
      occurrences.push({
        id: `${hit.token}-${occurrences.length + 1}`,
        page: 0,
        rects: [],
        enabled: !off.has(hit.token),
        source: hit.source,
        score: hit.score,
        start: at,
        end: at + hit.value.length,
      });
      cursor = at + Math.max(1, hit.value.length);
    }
    if (occurrences.length === 0) {
      occurrences.push({
        id: `${hit.token}-1`,
        page: 0,
        rects: [],
        enabled: !off.has(hit.token),
        source: hit.source,
        score: hit.score,
      });
    }
    entities.push({
      id: hit.token,
      token: hit.token,
      kind: hit.kind,
      value: hit.value,
      occurrences,
    });
  }
  return entities;
}

export function countEnabledEntities(entities: DocumentEntity[]): number {
  return entities.filter((entity) => entity.occurrences.some((occurrence) => occurrence.enabled))
    .length;
}

export function totalOccurrences(entities: DocumentEntity[]): number {
  return entities.reduce((sum, entity) => sum + entity.occurrences.length, 0);
}

export function documentSourceKind(file: File | null): DocumentSourceKind {
  if (!file) return "text";
  const type = file.type.toLowerCase();
  const name = file.name.toLowerCase();
  if (type === "application/pdf" || name.endsWith(".pdf")) return "pdf";
  if (type.startsWith("image/")) return "image";
  return "text";
}

export function isDocumentRecord(value: unknown): value is DocumentRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<DocumentRecord>;
  return typeof record.id === "string" && typeof record.name === "string";
}
