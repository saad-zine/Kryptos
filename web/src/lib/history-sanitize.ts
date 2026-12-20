// Retention rules for saved document history.
//
// The original file and original entity values are only persisted when the
// user opted in to "Keep originals in history". Otherwise history keeps the
// token mapping, page geometry and anonymized output without the raw values.

import type { DocumentBlobKind, DocumentEntity, DocumentPage } from "./document-model.ts";

/** Strip original entity values unless the user chose to keep originals. */
export function sanitizeHistoryEntities(
  entities: DocumentEntity[],
  keepOriginal: boolean,
): DocumentEntity[] {
  if (keepOriginal) return entities;
  return entities.map((entity) => ({ ...entity, value: "" }));
}

/** Strip original page text spans while keeping redaction box geometry. */
export function sanitizeHistoryPages(
  pages: DocumentPage[],
  keepOriginal: boolean,
): DocumentPage[] {
  if (keepOriginal) return pages;
  return pages.map((page) => ({
    ...page,
    text: page.text.map((span) => ({ ...span, text: "" })),
  }));
}

/** Original blobs are only stored when the record opted in to keeping them. */
export function shouldStoreBlob(kind: DocumentBlobKind, keepOriginal: boolean): boolean {
  return kind !== "original" || keepOriginal;
}
