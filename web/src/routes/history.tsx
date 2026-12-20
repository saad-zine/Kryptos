import { createFileRoute, Link } from "@tanstack/react-router";
import {
  Download,
  Eye,
  EyeOff,
  FileText,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { downloadBlob } from "@/lib/blur";
import type {
  DocumentEntity,
  DocumentSourceKind,
} from "@/lib/document-model";
import { totalOccurrences } from "@/lib/document-model";
import { formatSize } from "@/lib/files";
import { useVault } from "@/lib/store";
import { useDocumentBundle, useDocuments } from "@/lib/use-documents";

export const Route = createFileRoute("/history")({ component: HistoryPage });

function HistoryPage() {
  const retention = useVault((s) => s.historyRetentionDays);
  const { documents, loading, error, refresh, remove } = useDocuments(retention);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return documents;
    return documents.filter((doc) => doc.name.toLowerCase().includes(q));
  }, [documents, query]);

  useEffect(() => {
    if (documents.length === 0) {
      setSelectedId(null);
      return;
    }
    if (!selectedId || !documents.some((doc) => doc.id === selectedId)) {
      setSelectedId(documents[0].id);
    }
  }, [documents, selectedId]);

  async function removeDocument(id: string) {
    await remove(id);
    setSelectedId((current) => (current === id ? null : current));
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-end justify-between gap-3 px-6 py-4 md:px-10">
        <div>
          <div className="text-[11px] text-faint">History</div>
          <h1 className="text-sm text-fg">Documents and their anonymized copies</h1>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void refresh()}
            className="inline-flex items-center gap-2 rounded-full px-3 py-2 text-sm text-muted transition-colors hover:bg-raised/60 hover:text-fg"
          >
            <RefreshCw className="size-3.5" />
            Refresh
          </button>
          <Link
            to="/anonymize"
            className="rounded-full bg-fg px-4 py-2 text-sm text-ink transition-opacity hover:opacity-90"
          >
            New pass
          </Link>
        </div>
      </div>

      <div className="grid min-h-0 flex-1 lg:grid-cols-[320px_1fr]">
        <aside className="flex min-h-0 flex-col border-b border-line/60 lg:border-r lg:border-b-0">
          <div className="px-4 pb-3">
            <label className="flex items-center gap-2 rounded-lg border border-line bg-surface/60 px-3 py-2 text-sm text-fg focus-within:border-muted">
              <FileText className="size-4 shrink-0 text-faint" />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search documents…"
                aria-label="Search history"
                className="w-full bg-transparent outline-none placeholder:text-faint"
              />
            </label>
          </div>

          <div className="nice-scroll min-h-0 flex-1 overflow-y-auto px-2 pb-4">
            {loading && (
              <div className="flex items-center gap-2 px-3 py-4 text-sm text-muted">
                <Loader2 className="size-4 animate-spin" />
                Loading history…
              </div>
            )}
            {!loading && error && (
              <p className="mx-2 rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">{error}</p>
            )}
            {!loading && !error && documents.length === 0 && (
              <div className="mx-3 mt-4 rounded-xl border border-line/70 bg-surface/40 px-4 py-5 text-sm text-muted">
                <p className="font-bold text-fg">No documents yet</p>
                <p className="mt-1 text-xs leading-relaxed">
                  Run a pass in the Anonymize tab and save it to see the original and anonymized
                  versions here.
                </p>
                <Link
                  to="/anonymize"
                  className="mt-3 inline-block rounded-full bg-raised px-3 py-1.5 text-xs font-bold text-fg hover:bg-line/60"
                >
                  Open Anonymize
                </Link>
              </div>
            )}
            {!loading && !error && documents.length > 0 && visible.length === 0 && (
              <p className="px-3 py-4 text-xs text-faint">No documents match “{query}”.</p>
            )}
            <ul className="space-y-1">
              {visible.map((doc) => (
                <li key={doc.id}>
                  <button
                    type="button"
                    onClick={() => setSelectedId(doc.id)}
                    aria-current={doc.id === selectedId ? "true" : undefined}
                    className={`w-full rounded-lg px-3 py-2.5 text-left transition-colors ${
                      doc.id === selectedId
                        ? "bg-raised text-fg"
                        : "text-muted hover:bg-raised/60 hover:text-fg"
                    }`}
                  >
                    <span className="flex items-center gap-2">
                      <SourceIcon kind={doc.sourceKind} />
                      <span className="min-w-0 flex-1 truncate text-[13px] font-bold">
                        {doc.name}
                      </span>
                    </span>
                    <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-faint">
                      <span>{formatDate(doc.createdAt)}</span>
                      <span>·</span>
                      <span>{doc.pageCount} {doc.pageCount === 1 ? "page" : "pages"}</span>
                      <span>·</span>
                      <span>{doc.entityCount} hidden</span>
                      {doc.originalRetained && (
                        <span className="rounded-full bg-lime/10 px-1.5 py-0.5 text-[10px] text-lime">
                          original kept
                        </span>
                      )}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </aside>

        <section className="nice-scroll min-h-0 overflow-y-auto">
          {selectedId ? (
            <DocumentDetail
              key={selectedId}
              id={selectedId}
              onDelete={() => void removeDocument(selectedId)}
            />
          ) : (
            <div className="flex h-full min-h-64 items-center justify-center px-6 text-center text-sm text-faint">
              Select a document to view its mapping and downloads.
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function DocumentDetail({ id, onDelete }: { id: string; onDelete: () => void }) {
  const { bundle, loading, error, reload } = useDocumentBundle(id);
  const [showOriginals, setShowOriginals] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const outputUrl = useBlobUrl(bundle?.output);
  const originalUrl = useBlobUrl(bundle?.original);
  const outputText = useBlobText(bundle?.output);
  const originalText = useBlobText(bundle?.original);

  if (loading) {
    return (
      <div className="flex items-center gap-2 px-6 py-10 text-sm text-muted">
        <Loader2 className="size-4 animate-spin" />
        Loading document…
      </div>
    );
  }
  if (error || !bundle) {
    return (
      <div className="px-6 py-10 text-sm text-danger">{error || "Document not found."}</div>
    );
  }

  const { record, entities, pages } = bundle;
  const outputExt = extensionFor(record.outputMime, record.sourceKind);
  const downloadName = `anonymized-${record.id.slice(0, 8)}.${outputExt}`;
  const hasRetainedValues = entities.some((entity) => entity.value.length > 0);

  return (
    <div className="mx-auto max-w-5xl px-6 py-6 md:px-10">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <SourceIcon kind={record.sourceKind} />
            <h2 className="truncate text-lg font-medium tracking-tight text-fg">{record.name}</h2>
          </div>
          <p className="mt-1 text-[12px] text-faint">
            {formatDate(record.createdAt)} · {record.pageCount}{" "}
            {record.pageCount === 1 ? "page" : "pages"} · {formatSize(record.size)} ·{" "}
            {pages.length > 0 ? `${pages.length} page model${pages.length === 1 ? "" : "s"}` : "no page model"}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
            <span className="inline-flex items-center gap-1 rounded-full bg-lime/10 px-2 py-0.5 text-lime">
              <ShieldCheck className="size-3" />
              {record.entityCount} entities hidden
            </span>
            {record.originalRetained ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-raised px-2 py-0.5 text-muted">
                <Eye className="size-3" />
                Original retained locally
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-full bg-raised px-2 py-0.5 text-muted">
                <EyeOff className="size-3" />
                Original not retained
              </span>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void reload()}
            title="Reload document"
            className="rounded-full border border-line/70 p-2 text-muted hover:border-muted hover:text-fg"
          >
            <RefreshCw className="size-4" />
          </button>
          {record.originalRetained && bundle.original && bundle.entities.length > 0 && (
            <Link
              to="/anonymize"
              search={{ document: record.id }}
              className="inline-flex items-center gap-2 rounded-full border border-line/70 px-4 py-2 text-sm text-fg transition-colors hover:border-muted hover:bg-raised/60"
            >
              <Eye className="size-4" />
              Open in review
            </Link>
          )}
          <button
            type="button"
            disabled={!bundle.output}
            onClick={() => bundle.output && downloadBlob(bundle.output, downloadName)}
            className="inline-flex items-center gap-2 rounded-full bg-fg px-4 py-2 text-sm text-ink disabled:opacity-40"
          >
            <Download className="size-4" />
            Download anonymized
          </button>
          {confirmDelete ? (
            <span className="inline-flex items-center gap-2 rounded-full border border-danger/40 px-2 py-1 text-xs">
              <span className="text-danger">Delete?</span>
              <button
                type="button"
                onClick={onDelete}
                className="rounded-full px-2 py-1 font-bold text-danger hover:bg-danger/10"
              >
                Yes
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="rounded-full px-2 py-1 text-muted hover:text-fg"
              >
                Cancel
              </button>
            </span>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="inline-flex items-center gap-2 rounded-full border border-line/70 px-3 py-2 text-sm text-muted hover:border-danger/60 hover:text-danger"
            >
              <Trash2 className="size-4" />
              Delete
            </button>
          )}
        </div>
      </div>

      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line/70 bg-surface/40 px-4 py-3">
        <div className="text-[12px] text-muted">
          {record.originalRetained && hasRetainedValues ? (
            showOriginals ? (
              "Showing original values and original file."
            ) : (
              "Original values are hidden. Reveal them only when you need the mapping."
            )
          ) : (
            "Original values were not saved for this document. Tokens and the anonymized copy remain available."
          )}
        </div>
        {(record.originalRetained || hasRetainedValues) && (
          <button
            type="button"
            role="switch"
            aria-checked={showOriginals}
            onClick={() => setShowOriginals((value) => !value)}
            className="inline-flex items-center gap-2 rounded-full border border-line/70 px-3 py-1.5 text-xs text-muted transition-colors hover:border-muted hover:text-fg"
          >
            {showOriginals ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
            {showOriginals ? "Hide originals" : "Reveal originals"}
          </button>
        )}
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <PreviewPane
          title="Anonymized copy"
          blob={bundle.output}
          url={outputUrl}
          text={outputText}
          empty="The anonymized copy is not available."
        />
        <PreviewPane
          title="Original"
          blob={bundle.original}
          url={originalUrl}
          text={originalText}
          empty={
            record.originalRetained
              ? "The original file could not be read."
              : "The original file was not retained (enable “Keep originals in history” before saving)."
          }
          hidden={Boolean(bundle.original) && !showOriginals}
          hiddenLabel="Original hidden"
        />
      </div>

      <EntityMapping
        entities={entities}
        showOriginals={showOriginals}
        hasRetainedValues={hasRetainedValues}
      />
    </div>
  );
}

function PreviewPane({
  title,
  blob,
  url,
  text,
  empty,
  hidden = false,
  hiddenLabel,
}: {
  title: string;
  blob?: Blob;
  url: string;
  text: string | null;
  empty: string;
  hidden?: boolean;
  hiddenLabel?: string;
}) {
  return (
    <section className="overflow-hidden rounded-xl border border-line/70 bg-surface/40">
      <header className="flex items-center justify-between border-b border-line/60 px-4 py-2.5">
        <h3 className="text-xs font-bold tracking-wide text-muted uppercase">{title}</h3>
        {blob && (
          <span className="text-[11px] text-faint">
            {blob.type || "file"} · {formatSize(blob.size)}
          </span>
        )}
      </header>
      <div className="min-h-44 p-4">
        {!blob ? (
          <p className="text-xs leading-relaxed text-faint">{empty}</p>
        ) : hidden ? (
          <div className="flex min-h-36 items-center justify-center rounded-lg border border-dashed border-line/70 px-4 text-center text-xs text-faint">
            {hiddenLabel || "Hidden"}
          </div>
        ) : blob.type.startsWith("text/") || blob.type === "application/json" ? (
          <pre className="nice-scroll max-h-72 overflow-auto font-sans text-[12px] leading-relaxed whitespace-pre-wrap text-fg">
            {text ?? "Reading…"}
          </pre>
        ) : blob.type === "application/pdf" ? (
          <iframe
            title={title}
            src={`${url}#toolbar=0`}
            className="h-72 w-full rounded-lg border border-line/60 bg-white"
          />
        ) : blob.type.startsWith("image/") ? (
          <img
            src={url}
            alt={title}
            className="mx-auto max-h-72 rounded-lg border border-line/60 object-contain"
          />
        ) : (
          <a
            href={url}
            download
            className="text-xs font-bold text-lime underline underline-offset-2"
          >
            Download file
          </a>
        )}
      </div>
    </section>
  );
}

function EntityMapping({
  entities,
  showOriginals,
  hasRetainedValues,
}: {
  entities: DocumentEntity[];
  showOriginals: boolean;
  hasRetainedValues: boolean;
}) {
  if (entities.length === 0) {
    return (
      <section className="mt-4 rounded-xl border border-line/70 bg-surface/40 p-4">
        <h3 className="text-sm font-medium text-fg">Entity mapping</h3>
        <p className="mt-1 text-xs text-faint">No sensitive values were saved for this document.</p>
      </section>
    );
  }
  return (
    <section className="mt-4 overflow-hidden rounded-xl border border-line/70 bg-surface/40">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line/60 px-4 py-3">
        <h3 className="text-sm font-medium text-fg">Entity mapping</h3>
        <span className="text-[11px] text-faint">
          {entities.length} values · {totalOccurrences(entities)} occurrences · saved selection
        </span>
      </header>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-[12px]">
          <thead>
            <tr className="border-b border-line/60 text-[10px] tracking-wide text-faint uppercase">
              <th className="px-4 py-2 font-medium">Kind</th>
              <th className="px-4 py-2 font-medium">Original</th>
              <th className="px-4 py-2 font-medium">Token</th>
              <th className="px-4 py-2 font-medium">Selection</th>
              <th className="px-4 py-2 text-right font-medium">Occurrences</th>
              <th className="px-4 py-2 text-right font-medium">Hidden</th>
            </tr>
          </thead>
          <tbody>
            {entities.map((entity) => {
              const total = entity.occurrences.length;
              const enabled = entity.occurrences.filter((occurrence) => occurrence.enabled).length;
              return (
                <tr key={entity.id} className="border-b border-line/40 last:border-0">
                  <td className="px-4 py-2.5">
                    <span className="rounded-full bg-raised px-2 py-0.5 text-[10px] text-muted">
                      {entity.kind}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-fg">
                    {entity.value ? (
                      showOriginals || !hasRetainedValues ? (
                        entity.value
                      ) : (
                        <span className="tracking-widest text-faint">••••••••</span>
                      )
                    ) : (
                      <span className="text-faint">not retained</span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 font-mono text-[11px] text-lime">{entity.token}</td>
                  <td className="px-4 py-2.5">
                    <span className="flex flex-wrap gap-1">
                      {entity.occurrences.map((occurrence, index) => (
                        <span
                          key={occurrence.id}
                          title={`Page ${occurrence.page + 1} · ${
                            occurrence.enabled ? "hidden" : "shown in clear"
                          }`}
                          className={`rounded-full px-1.5 py-0.5 text-[10px] tabular-nums ${
                            occurrence.enabled
                              ? "bg-lime/15 text-lime"
                              : "bg-raised text-faint"
                          }`}
                        >
                          #{index + 1}
                          {occurrence.page > 0 ? ` p${occurrence.page + 1}` : ""}
                        </span>
                      ))}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-right text-muted tabular-nums">
                    {total}
                  </td>
                  <td className="px-4 py-2.5 text-right tabular-nums">
                    <span className={enabled === total ? "text-lime" : "text-muted"}>
                      {enabled}/{total}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function SourceIcon({ kind }: { kind: DocumentSourceKind }) {
  if (kind === "image") return <ImageIcon className="size-4 shrink-0 text-muted" />;
  return <FileText className="size-4 shrink-0 text-muted" />;
}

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

function extensionFor(mime: string | undefined, sourceKind: DocumentSourceKind) {
  if (mime?.includes("pdf")) return "pdf";
  if (mime?.startsWith("image/")) return mime.split("/")[1]?.replace("jpeg", "jpg") || "png";
  if (mime?.includes("json")) return "json";
  if (mime?.startsWith("text/")) return "txt";
  if (sourceKind === "pdf") return "pdf";
  if (sourceKind === "image") return "png";
  return "txt";
}

function useBlobUrl(blob?: Blob) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (!blob) {
      setUrl("");
      return;
    }
    const next = URL.createObjectURL(blob);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob]);
  return url;
}

function useBlobText(blob?: Blob) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    if (!blob || (!blob.type.startsWith("text/") && blob.type !== "application/json")) {
      setText(null);
      return;
    }
    let live = true;
    void blob
      .text()
      .then((value) => {
        if (live) setText(value);
      })
      .catch(() => {
        if (live) setText("");
      });
    return () => {
      live = false;
    };
  }, [blob]);
  return text;
}
