import { createFileRoute, Link } from "@tanstack/react-router";
import { FileText, History as HistoryIcon, Image as ImageIcon, Loader2, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { MarkSearch } from "@/components/marks";
import type { DocumentRecord } from "@/lib/document-model";
import { deleteDocument, listDocuments, pruneDocuments } from "@/lib/document-store";
import { useVault } from "@/lib/store";

export const Route = createFileRoute("/history")({ component: HistoryPage });

function formatDate(value: number) {
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(value));
  } catch {
    return new Date(value).toLocaleString();
  }
}

function HistoryPage() {
  const retention = useVault((s) => s.historyRetentionDays);
  const [documents, setDocuments] = useState<DocumentRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [confirmId, setConfirmId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      if (retention > 0) await pruneDocuments(retention);
      setDocuments(await listDocuments());
    } catch {
      setDocuments([]);
    } finally {
      setLoading(false);
    }
  }, [retention]);

  useEffect(() => {
    void load();
  }, [load]);

  async function remove(id: string) {
    try {
      await deleteDocument(id);
      setDocuments((cur) => cur.filter((d) => d.id !== id));
    } catch {
      /* ignore */
    } finally {
      setConfirmId(null);
    }
  }

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return documents;
    return documents.filter((d) => d.name.toLowerCase().includes(q));
  }, [documents, query]);

  return (
    <div className="nice-scroll h-full overflow-y-auto">
      <div className="mx-auto max-w-3xl px-6 py-10 md:px-10 md:py-12">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-[-0.025em] text-fg md:text-3xl">
              History
            </h1>
            <p className="mt-1.5 text-[13px] tracking-[-0.01em] text-muted">
              {documents.length} {documents.length === 1 ? "document" : "documents"} saved locally
            </p>
          </div>
          <Link
            to="/anonymize"
            className="rounded-full bg-fg px-4 py-2 text-[13px] font-semibold text-ink transition-opacity hover:opacity-90"
          >
            New scan
          </Link>
        </div>

        {documents.length > 0 && (
          <label className="mt-6 flex items-center gap-2.5 rounded-xl border border-line bg-raised px-3.5 py-2.5 text-muted transition-colors focus-within:border-muted/50 focus-within:text-fg">
            <MarkSearch className="size-4 shrink-0 text-faint" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter history"
              aria-label="Filter history"
              className="w-full bg-transparent text-[13px] tracking-[-0.01em] text-fg outline-none placeholder:text-faint"
            />
          </label>
        )}

        <div className="mt-6">
          {loading ? (
            <div className="flex items-center gap-2 py-12 text-[13px] text-muted">
              <Loader2 className="size-4 animate-spin" aria-hidden />
              Loading…
            </div>
          ) : visible.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-2xl border border-line/80 bg-raised/40 px-6 py-16 text-center">
              <span className="flex size-10 items-center justify-center rounded-full bg-raised text-faint">
                <HistoryIcon className="size-4" aria-hidden />
              </span>
              <p className="mt-3 text-[13px] font-medium text-fg">
                {query.trim() ? "No matching documents" : "No saved documents yet"}
              </p>
              <p className="mt-1 text-[12px] text-muted">
                {query.trim()
                  ? "Try a different search term."
                  : "Save a document from Anonymize to find it here."}
              </p>
            </div>
          ) : (
            <ul className="space-y-2">
              {visible.map((doc) => {
                const Icon = doc.sourceKind === "image" ? ImageIcon : FileText;
                const confirming = confirmId === doc.id;
                return (
                  <li
                    key={doc.id}
                    className="flex items-center gap-3 rounded-xl border border-line/70 bg-raised/50 px-4 py-3 transition-colors hover:border-line hover:bg-raised"
                  >
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-bg text-muted">
                      <Icon className="size-4" aria-hidden />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[13px] font-medium tracking-[-0.01em] text-fg">
                        {doc.name}
                      </p>
                      <p className="mt-0.5 truncate text-[12px] tabular-nums text-faint">
                        {formatDate(doc.createdAt)} · {doc.entityCount} hidden
                        {!doc.originalRetained && " · original not kept"}
                      </p>
                    </div>
                    {confirming ? (
                      <div className="flex shrink-0 items-center gap-2 text-[12px]">
                        <button
                          type="button"
                          onClick={() => void remove(doc.id)}
                          className="rounded-lg bg-danger/15 px-2.5 py-1 font-medium text-danger hover:bg-danger/25"
                        >
                          Delete
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmId(null)}
                          className="rounded-lg px-2 py-1 text-muted hover:bg-bg hover:text-fg"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmId(doc.id)}
                        aria-label={`Delete ${doc.name}`}
                        title="Delete"
                        className="flex size-8 shrink-0 items-center justify-center rounded-lg text-faint transition-colors hover:bg-bg hover:text-danger"
                      >
                        <Trash2 className="size-4" aria-hidden />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
