import { useCallback, useEffect, useState } from "react";
import type { DocumentBundle, DocumentRecord } from "@/lib/document-model";
import {
  deleteDocument,
  getDocumentBundle,
  listDocuments,
  pruneDocuments,
} from "@/lib/document-store";

export type DocumentListState = {
  documents: DocumentRecord[];
  loading: boolean;
  error: string;
  refresh: () => Promise<void>;
  remove: (id: string) => Promise<void>;
};

export function useDocuments(retentionDays = 0): DocumentListState {
  const [documents, setDocuments] = useState<DocumentRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    try {
      if (retentionDays > 0) await pruneDocuments(retentionDays);
      const rows = await listDocuments();
      setDocuments(rows);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not read history.");
    } finally {
      setLoading(false);
    }
  }, [retentionDays]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const remove = useCallback(async (id: string) => {
    await deleteDocument(id);
    setDocuments((current) => current.filter((doc) => doc.id !== id));
  }, []);

  return { documents, loading, error, refresh, remove };
}

export type DocumentBundleState = {
  bundle: DocumentBundle | null;
  loading: boolean;
  error: string;
  reload: () => Promise<void>;
};

export function useDocumentBundle(id: string | null): DocumentBundleState {
  const [bundle, setBundle] = useState<DocumentBundle | null>(null);
  const [loading, setLoading] = useState(Boolean(id));
  const [error, setError] = useState("");

  const reload = useCallback(async () => {
    if (!id) {
      setBundle(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const next = await getDocumentBundle(id);
      setBundle(next);
      setError(next ? "" : "That document is no longer in history.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the document.");
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { bundle, loading, error, reload };
}
