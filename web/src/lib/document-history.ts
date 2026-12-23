// Bridges the current text/tabular anonymize pass to the document history.
// The PDF analyzer will later provide real page geometry; this keeps the
// storage contract usable and testable in the meantime.

import type { Hit } from "@/lib/anonymize";
import {
  applyDecisionsToEntities,
  type DecisionMap,
} from "@/lib/anonymize-decisions";
import { sanitizeHistoryEntities, sanitizeHistoryPages } from "@/lib/history-sanitize";
import {
  buildDocumentEntities,
  documentSourceKind,
  newDocumentId,
  type DocumentBlobKind,
  type DocumentPage,
  type DocumentRecord,
  type DocumentSourceKind,
} from "@/lib/document-model";
import { saveDocument } from "@/lib/document-store";

export type SaveAnonymizedPassInput = {
  id?: string;
  name: string;
  source: string;
  anonymized: string;
  hits: Hit[];
  disabled: string[];
  file?: File | null;
  keepOriginal: boolean;
  sourceKind?: DocumentSourceKind;
  /** Review choices (keep, rename, reclassify) to bake into saved entities. */
  decisions?: DecisionMap;
};

export function sanitizeHistoryName(name: string): string {
  const clean = name.trim().replace(/[\\/:*?"<>|]+/g, "-");
  return clean.slice(0, 120) || "Untitled document";
}

/**
 * Persist a completed pass. The original blob is only stored when the user
 * opted in; otherwise history keeps just the anonymized output and mapping.
 */
export async function saveAnonymizedPass(
  input: SaveAnonymizedPassInput,
): Promise<DocumentRecord> {
  const id = input.id ?? newDocumentId();
  const now = Date.now();
  const sourceKind = input.sourceKind ?? documentSourceKind(input.file ?? null);
  const baseEntities = buildDocumentEntities(input.hits, input.source, input.disabled);
  const entities = sanitizeHistoryEntities(
    input.decisions ? applyDecisionsToEntities(baseEntities, input.decisions) : baseEntities,
    input.keepOriginal,
  );
  const pages: DocumentPage[] = sanitizeHistoryPages(
    [
      {
        index: 0,
        width: 1,
        height: 1,
        kind: "digital",
        // Only retain original page text when the user opted in to keeping originals.
        text: [
          {
            text: input.source,
            rect: { x: 0, y: 0, width: 1, height: 1 },
            source: "embedded",
          },
        ],
        images: [],
      },
    ],
    input.keepOriginal,
  );
  const blobs: Partial<Record<DocumentBlobKind, Blob>> = {
    output: new Blob([input.anonymized], { type: "text/plain;charset=utf-8" }),
  };
  if (input.keepOriginal) {
    blobs.original =
      input.file ?? new Blob([input.source], { type: "text/plain;charset=utf-8" });
  }
  const record: DocumentRecord = {
    id,
    name: sanitizeHistoryName(input.name),
    mime: input.file?.type || "text/plain",
    size: input.file?.size ?? new Blob([input.source]).size,
    sourceKind,
    pageCount: 1,
    createdAt: now,
    updatedAt: now,
    status: "ready",
    keepOriginal: input.keepOriginal,
    originalRetained: false,
    hasOutput: true,
    entityCount: entities.length,
  };
  return saveDocument({ record, pages, entities, blobs });
}
