// Live page preview for PDF documents.
//
// Each page is rendered once from the source PDF into an offscreen canvas,
// then redrawn through the same `drawRedactedPage` pass used by the exporter.
// That means the preview shows exactly what will leave the browser: opaque
// patches and replacement labels over the original page raster.

import { ChevronLeft, ChevronRight, Loader2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { DocumentEntity, DocumentPage } from "@/lib/document-model";
import { drawRedactedPage } from "@/lib/document-render";

type PdfReviewProps = {
  file: Blob;
  pages: DocumentPage[];
  entities: DocumentEntity[];
  disabled: string[];
  activeToken?: string | null;
  showOriginal?: boolean;
};

type PdfPageLike = {
  getViewport: (params: { scale: number }) => { width: number; height: number };
  render: (params: { canvas: HTMLCanvasElement; viewport: unknown }) => { promise: Promise<void> };
  cleanup?: () => void;
};

type PdfDocumentLike = {
  numPages: number;
  getPage: (pageNumber: number) => Promise<PdfPageLike>;
};

type PdfTaskLike = {
  promise: Promise<PdfDocumentLike>;
  destroy: () => Promise<void>;
};

async function loadPdfjs() {
  const pdfjs = await import("pdfjs-dist");
  const workerUrl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  return pdfjs;
}

export function PdfReview({
  file,
  pages,
  entities,
  disabled,
  activeToken = null,
  showOriginal = false,
}: PdfReviewProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sourceRef = useRef<HTMLCanvasElement | null>(null);
  const [pdf, setPdf] = useState<PdfDocumentLike | null>(null);
  const [pageIndex, setPageIndex] = useState(0);
  const [version, setVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const pageCount = Math.max(1, pages.length || pdf?.numPages || 1);
  const current = Math.min(pageIndex, pageCount - 1);

  useEffect(() => {
    setPageIndex(0);
    setPdf(null);
    setLoading(true);
    setError("");
    sourceRef.current = null;
    let cancelled = false;
    let task: PdfTaskLike | null = null;
    void (async () => {
      try {
        const pdfjs = await loadPdfjs();
        const data = new Uint8Array(await file.arrayBuffer());
        task = pdfjs.getDocument({ data }) as unknown as PdfTaskLike;
        const doc = await task.promise;
        if (cancelled) return;
        setPdf(doc);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not open the PDF preview.");
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      void task?.destroy().catch(() => undefined);
    };
  }, [file]);

  useEffect(() => {
    if (!pdf) return;
    let cancelled = false;
    sourceRef.current = null;
    setLoading(true);
    setError("");
    void (async () => {
      try {
        const pdfPage = await pdf.getPage(current + 1);
        if (cancelled) return;
        const base = pdfPage.getViewport({ scale: 1 });
        const targetWidth = 1200;
        const scale = Math.min(2, Math.max(1, targetWidth / Math.max(1, base.width)));
        const viewport = pdfPage.getViewport({ scale });
        const offscreen = document.createElement("canvas");
        offscreen.width = Math.max(1, Math.ceil(viewport.width));
        offscreen.height = Math.max(1, Math.ceil(viewport.height));
        await pdfPage.render({ canvas: offscreen, viewport }).promise;
        if (cancelled) return;
        pdfPage.cleanup?.();
        sourceRef.current = offscreen;
        setLoading(false);
        setVersion((value) => value + 1);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not render this page.");
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pdf, current]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const source = sourceRef.current;
    if (!canvas || !source) return;
    canvas.width = source.width;
    canvas.height = source.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(source, 0, 0);
    if (showOriginal) return;
    const page = pages[current];
    if (!page) return;
    drawRedactedPage(
      ctx,
      current,
      page,
      entities,
      new Set(disabled),
      canvas.width,
      canvas.height,
    );
  }, [version, current, pages, entities, disabled, showOriginal]);

  const activeRects = useMemo(() => {
    if (!activeToken || showOriginal) return [];
    const entity = entities.find((item) => item.token === activeToken);
    if (!entity) return [];
    return entity.occurrences
      .filter((occurrence) => occurrence.page === current && occurrence.enabled)
      .flatMap((occurrence) => occurrence.rects);
  }, [activeToken, entities, current, showOriginal]);

  return (
    <div className="flex min-h-0 flex-1 flex-col px-4 pb-6 md:px-6">
      {error ? (
        <p role="alert" className="mx-auto max-w-md rounded-xl bg-danger/10 px-4 py-3 text-[12px] text-danger">
          {error}
        </p>
      ) : (
        <div className="flex flex-1 items-center justify-center">
          <div className="relative inline-block min-h-48 min-w-48 max-w-full">
            <canvas
              ref={canvasRef}
              aria-label={`Page ${current + 1} preview`}
              className={`block h-auto max-h-[64vh] w-auto max-w-full rounded-lg border border-line/60 bg-white shadow-[0_18px_50px_-32px_rgba(0,0,0,0.75)] transition-opacity ${
                loading ? "opacity-0" : "opacity-100"
              }`}
            />
            {loading && (
              <div className="absolute inset-0 flex items-center justify-center rounded-lg border border-line/60 bg-surface/60">
                <Loader2 className="size-5 animate-spin text-lime" aria-hidden />
                <span className="sr-only">Preparing page preview…</span>
              </div>
            )}
            {!loading && activeRects.length > 0 && (
              <div aria-hidden className="pointer-events-none absolute inset-0">
                {activeRects.map((rect, index) => (
                  <div
                    key={index}
                    className="absolute rounded-[2px] border-2 border-lime bg-lime/10"
                    style={{
                      left: `${rect.x * 100}%`,
                      top: `${rect.y * 100}%`,
                      width: `${rect.width * 100}%`,
                      height: `${rect.height * 100}%`,
                    }}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {pageCount > 1 && (
        <div className="mt-3 flex items-center justify-center gap-3 text-[12px] text-muted">
          <button
            type="button"
            onClick={() => setPageIndex((value) => Math.max(0, value - 1))}
            disabled={current === 0}
            aria-label="Previous page"
            className="rounded-full border border-line/70 p-1.5 transition-colors hover:border-muted hover:text-fg disabled:opacity-30"
          >
            <ChevronLeft className="size-3.5" aria-hidden />
          </button>
          <span className="tabular-nums text-fg">
            {current + 1} <span className="text-faint">/ {pageCount}</span>
          </span>
          <button
            type="button"
            onClick={() => setPageIndex((value) => Math.min(pageCount - 1, value + 1))}
            disabled={current === pageCount - 1}
            aria-label="Next page"
            className="rounded-full border border-line/70 p-1.5 transition-colors hover:border-muted hover:text-fg disabled:opacity-30"
          >
            <ChevronRight className="size-3.5" aria-hidden />
          </button>
        </div>
      )}
    </div>
  );
}
