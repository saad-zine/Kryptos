// IndexedDB persistence for processed documents.
//
// localStorage is too small for PDFs/images and blocks the main thread, so
// document metadata, page geometry, entities and blobs live in IndexedDB.
// Original file blobs are only written when the record opts in to keeping them.

import { shouldStoreBlob } from "@/lib/history-sanitize";
import {
  DOCUMENT_SCHEMA_VERSION,
  blobKey,
  countEnabledEntities,
  isDocumentRecord,
  type DocumentBlobKind,
  type DocumentBundle,
  type DocumentEntity,
  type DocumentPage,
  type DocumentRecord,
  type StoredBlob,
  type StoredEntity,
  type StoredPage,
} from "@/lib/document-model";

const DB_NAME = "kryptos-documents";
const DB_VERSION = 1;
const STORES = {
  documents: "documents",
  pages: "pages",
  entities: "entities",
  blobs: "blobs",
  meta: "meta",
} as const;

let dbPromise: Promise<IDBDatabase> | null = null;

function hasIndexedDb() {
  return typeof indexedDB !== "undefined";
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed."));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed."));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction was aborted."));
  });
}

function openDatabase(): Promise<IDBDatabase> {
  if (!hasIndexedDb()) {
    return Promise.reject(new Error("Document storage is only available in the browser."));
  }
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORES.documents)) {
        const store = db.createObjectStore(STORES.documents, { keyPath: "id" });
        store.createIndex("createdAt", "createdAt");
      }
      if (!db.objectStoreNames.contains(STORES.pages)) {
        const store = db.createObjectStore(STORES.pages, {
          keyPath: ["documentId", "index"],
        });
        store.createIndex("documentId", "documentId");
      }
      if (!db.objectStoreNames.contains(STORES.entities)) {
        const store = db.createObjectStore(STORES.entities, {
          keyPath: ["documentId", "id"],
        });
        store.createIndex("documentId", "documentId");
      }
      if (!db.objectStoreNames.contains(STORES.blobs)) {
        const store = db.createObjectStore(STORES.blobs, { keyPath: "key" });
        store.createIndex("documentId", "documentId");
      }
      if (!db.objectStoreNames.contains(STORES.meta)) {
        db.createObjectStore(STORES.meta, { keyPath: "key" });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      const tx = db.transaction(STORES.meta, "readwrite");
      tx.objectStore(STORES.meta).put({
        key: "schema",
        version: DOCUMENT_SCHEMA_VERSION,
      });
      tx.oncomplete = () => resolve(db);
      tx.onerror = () => resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error ?? new Error("Could not open document storage."));
    };
    req.onblocked = () => {
      dbPromise = null;
      reject(new Error("Document storage is blocked by another tab."));
    };
  });
  return dbPromise;
}

export type SaveDocumentInput = {
  record: DocumentRecord;
  pages: DocumentPage[];
  entities: DocumentEntity[];
  blobs?: Partial<Record<DocumentBlobKind, Blob>>;
};

async function deleteChildren(db: IDBDatabase, documentId: string): Promise<void> {
  const tx = db.transaction(
    [STORES.pages, STORES.entities, STORES.blobs],
    "readwrite",
  );
  for (const storeName of [STORES.pages, STORES.entities, STORES.blobs] as const) {
    const store = tx.objectStore(storeName);
    const keysReq = store.index("documentId").getAllKeys(IDBKeyRange.only(documentId));
    keysReq.onsuccess = () => {
      for (const key of keysReq.result) store.delete(key);
    };
  }
  await transactionDone(tx);
}

/** Create or replace a document, its pages, entities and blobs. */
export async function saveDocument(input: SaveDocumentInput): Promise<DocumentRecord> {
  const db = await openDatabase();
  const { record, pages, entities } = input;
  const storedBlobs: StoredBlob[] = [];
  for (const kind of ["thumbnail", "output", "original"] as const) {
    const blob = input.blobs?.[kind];
    if (!blob) continue;
    if (!shouldStoreBlob(kind, record.keepOriginal)) continue;
    storedBlobs.push({
      key: blobKey(record.id, kind),
      documentId: record.id,
      kind,
      blob,
      mime: blob.type || (kind === "original" ? record.mime : "application/octet-stream"),
      size: blob.size,
    });
  }
  const saved: DocumentRecord = {
    ...record,
    updatedAt: Date.now(),
    originalRetained: storedBlobs.some((blob) => blob.kind === "original"),
    hasOutput: storedBlobs.some((blob) => blob.kind === "output"),
    outputMime: storedBlobs.find((blob) => blob.kind === "output")?.mime,
    entityCount: countEnabledEntities(entities),
  };

  await deleteChildren(db, record.id);

  const tx = db.transaction(
    [STORES.documents, STORES.pages, STORES.entities, STORES.blobs],
    "readwrite",
  );
  tx.objectStore(STORES.documents).put(saved);
  const pageStore = tx.objectStore(STORES.pages);
  for (const page of pages) {
    pageStore.put({ ...page, documentId: record.id } satisfies StoredPage);
  }
  const entityStore = tx.objectStore(STORES.entities);
  for (const entity of entities) {
    entityStore.put({ ...entity, documentId: record.id } satisfies StoredEntity);
  }
  const blobStore = tx.objectStore(STORES.blobs);
  for (const blob of storedBlobs) blobStore.put(blob);
  await transactionDone(tx);
  return saved;
}

export async function listDocuments(): Promise<DocumentRecord[]> {
  if (!hasIndexedDb()) return [];
  const db = await openDatabase();
  const tx = db.transaction(STORES.documents, "readonly");
  const rows = await request(tx.objectStore(STORES.documents).getAll());
  return rows.filter(isDocumentRecord).sort((a, b) => b.createdAt - a.createdAt);
}

export async function getDocument(id: string): Promise<DocumentRecord | null> {
  if (!hasIndexedDb()) return null;
  const db = await openDatabase();
  const tx = db.transaction(STORES.documents, "readonly");
  const row = await request(tx.objectStore(STORES.documents).get(id));
  return isDocumentRecord(row) ? row : null;
}

export async function getDocumentPages(id: string): Promise<DocumentPage[]> {
  if (!hasIndexedDb()) return [];
  const db = await openDatabase();
  const tx = db.transaction(STORES.pages, "readonly");
  const rows = (await request(
    tx.objectStore(STORES.pages).index("documentId").getAll(IDBKeyRange.only(id)),
  )) as StoredPage[];
  return rows
    .map(({ documentId: _documentId, ...page }) => page)
    .sort((a, b) => a.index - b.index);
}

export async function getDocumentEntities(id: string): Promise<DocumentEntity[]> {
  if (!hasIndexedDb()) return [];
  const db = await openDatabase();
  const tx = db.transaction(STORES.entities, "readonly");
  const rows = (await request(
    tx.objectStore(STORES.entities).index("documentId").getAll(IDBKeyRange.only(id)),
  )) as StoredEntity[];
  return rows
    .map(({ documentId: _documentId, ...entity }) => entity)
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.value.localeCompare(b.value));
}

export async function getDocumentBlob(
  id: string,
  kind: DocumentBlobKind,
): Promise<Blob | null> {
  if (!hasIndexedDb()) return null;
  const db = await openDatabase();
  const tx = db.transaction(STORES.blobs, "readonly");
  const row = (await request(
    tx.objectStore(STORES.blobs).get(blobKey(id, kind)),
  )) as StoredBlob | undefined;
  return row?.blob ?? null;
}

export async function getDocumentBundle(id: string): Promise<DocumentBundle | null> {
  const record = await getDocument(id);
  if (!record) return null;
  const [pages, entities, original, output, thumbnail] = await Promise.all([
    getDocumentPages(id),
    getDocumentEntities(id),
    getDocumentBlob(id, "original"),
    getDocumentBlob(id, "output"),
    getDocumentBlob(id, "thumbnail"),
  ]);
  return {
    record,
    pages,
    entities,
    original: original ?? undefined,
    output: output ?? undefined,
    thumbnail: thumbnail ?? undefined,
  };
}

export async function deleteDocument(id: string): Promise<void> {
  if (!hasIndexedDb()) return;
  const db = await openDatabase();
  const tx = db.transaction(
    [STORES.documents, STORES.pages, STORES.entities, STORES.blobs],
    "readwrite",
  );
  tx.objectStore(STORES.documents).delete(id);
  for (const storeName of [STORES.pages, STORES.entities, STORES.blobs] as const) {
    const store = tx.objectStore(storeName);
    const keysReq = store.index("documentId").getAllKeys(IDBKeyRange.only(id));
    keysReq.onsuccess = () => {
      for (const key of keysReq.result) store.delete(key);
    };
  }
  await transactionDone(tx);
}

async function updateDocumentSummary(
  documentId: string,
  entities: DocumentEntity[],
): Promise<DocumentRecord | null> {
  const record = await getDocument(documentId);
  if (!record) return null;
  const updated: DocumentRecord = {
    ...record,
    entityCount: countEnabledEntities(entities),
    updatedAt: Date.now(),
  };
  const db = await openDatabase();
  const tx = db.transaction(STORES.documents, "readwrite");
  tx.objectStore(STORES.documents).put(updated);
  await transactionDone(tx);
  return updated;
}

async function putEntity(documentId: string, entity: DocumentEntity): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(STORES.entities, "readwrite");
  tx.objectStore(STORES.entities).put({ ...entity, documentId } satisfies StoredEntity);
  await transactionDone(tx);
}

/** Toggle one occurrence, keeping the token's other occurrences unchanged. */
export async function setOccurrenceEnabled(
  documentId: string,
  occurrenceId: string,
  enabled: boolean,
): Promise<DocumentEntity | null> {
  const entities = await getDocumentEntities(documentId);
  const index = entities.findIndex((item) =>
    item.occurrences.some((occurrence) => occurrence.id === occurrenceId),
  );
  if (index < 0) return null;
  const entity = entities[index];
  const updated: DocumentEntity = {
    ...entity,
    occurrences: entity.occurrences.map((occurrence) =>
      occurrence.id === occurrenceId ? { ...occurrence, enabled } : occurrence,
    ),
  };
  const nextEntities = entities.map((item, at) => (at === index ? updated : item));
  await putEntity(documentId, updated);
  await updateDocumentSummary(documentId, nextEntities);
  return updated;
}

/** Hide or show every occurrence of every entity in a document. */
export async function setAllOccurrencesEnabled(
  documentId: string,
  enabled: boolean,
): Promise<DocumentEntity[]> {
  const entities = await getDocumentEntities(documentId);
  const updated = entities.map((entity) => ({
    ...entity,
    occurrences: entity.occurrences.map((occurrence) => ({ ...occurrence, enabled })),
  }));
  const db = await openDatabase();
  const tx = db.transaction(STORES.entities, "readwrite");
  const store = tx.objectStore(STORES.entities);
  for (const entity of updated) {
    store.put({ ...entity, documentId } satisfies StoredEntity);
  }
  await transactionDone(tx);
  await updateDocumentSummary(documentId, updated);
  return updated;
}

/** Delete documents older than the retention window. */
export async function pruneDocuments(retentionDays: number): Promise<number> {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
  const cutoff = Date.now() - retentionDays * 86_400_000;
  const docs = await listDocuments();
  const stale = docs.filter((doc) => doc.createdAt < cutoff);
  for (const doc of stale) await deleteDocument(doc.id);
  return stale.length;
}

/** Remove every stored document and blob. */
export async function clearDocuments(): Promise<void> {
  if (!hasIndexedDb()) return;
  const db = await openDatabase();
  const tx = db.transaction(
    [STORES.documents, STORES.pages, STORES.entities, STORES.blobs],
    "readwrite",
  );
  for (const storeName of [
    STORES.documents,
    STORES.pages,
    STORES.entities,
    STORES.blobs,
  ] as const) {
    tx.objectStore(storeName).clear();
  }
  await transactionDone(tx);
}

export async function documentStorageEstimate(): Promise<{
  usage?: number;
  quota?: number;
}> {
  try {
    const estimate = await navigator.storage?.estimate?.();
    return { usage: estimate?.usage, quota: estimate?.quota };
  } catch {
    return {};
  }
}
