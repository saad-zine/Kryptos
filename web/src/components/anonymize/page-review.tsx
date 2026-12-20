// Page-based review workspace.
//
// The original and the anonymized page are shown side by side from the same
// raster. Detected spans are real buttons over the original page, token boxes
// are buttons over the anonymized page, and both select the same occurrence so
// the mapping stays in sync. Zoom and page navigation are keyboard accessible.

import {
  ChevronLeft,
  ChevronRight,
  Maximize2,
  Minus,
  Plus,
} from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type {
  DocumentEntity,
  DocumentPage,
  EntityOccurrence,
  ImageRegion,
  Rect,
} from "@/lib/document-model";
import {
  renderPagePreviews,
  type PagePreviewPair,
} from "@/lib/page-preview";

type PageReviewProps = {
  file: Blob;
  pages: DocumentPage[];
  entities: DocumentEntity[];
  activePage: number;
  onPageChange: (index: number) => void;
  selectedOccurrenceId?: string | null;
  onSelectOccurrence?: (occurrenceId: string) => void;
  busy?: boolean;
  /** Image documents can add manual redaction boxes by dragging. */
  onAddManual?: (rect: Rect) => void;
  onRemoveManual?: (regionId: string) => void;
};

type Box = {
  key: string;
  rect: Rect;
  entity: DocumentEntity;
  occurrence: EntityOccurrence;
  index: number;
  enabled: boolean;
};

const MIN_BOX = 0.01;
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2.5;
const ZOOM_STEP = 0.25;
const RENDER_SCALE = 1.5;

function clamp01(value: number) {
  return Math.min(1, Math.max(0, value));
}

function boxStyle(rect: Rect) {
  return {
    left: `${rect.x * 100}%`,
    top: `${rect.y * 100}%`,
    width: `${rect.width * 100}%`,
    height: `${rect.height * 100}%`,
  };
}

function imageBoxStyle(rect: Rect) {
  return boxStyle(rect);
}

function boxesForPage(
  entities: DocumentEntity[],
  pageIndex: number,
): Box[] {
  const boxes: Box[] = [];
  for (const entity of entities) {
    let index = 0;
    for (const occurrence of entity.occurrences) {
      index += 1;
      if (occurrence.page !== pageIndex) continue;
      occurrence.rects.forEach((rect, rectIndex) => {
        boxes.push({
          key: `${occurrence.id}-${rectIndex}`,
          rect,
          entity,
          occurrence,
          index,
          enabled: occurrence.enabled,
        });
      });
    }
  }
  return boxes;
}

export function PageReview({
  file,
  pages,
  entities,
  activePage,
  onPageChange,
  selectedOccurrenceId = null,
  onSelectOccurrence,
  busy = false,
  onAddManual,
  onRemoveManual,
}: PageReviewProps) {
  const [zoom, setZoom] = useState(1);
  const [pair, setPair] = useState<PagePreviewPair | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [manualMode, setManualMode] = useState(false);
  const [draft, setDraft] = useState<Rect | null>(null);
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const baseRef = useRef<{
    file: Blob;
    page: number;
    scale: number;
    canvas: HTMLCanvasElement;
  } | null>(null);
  const requestSeq = useRef(0);

  const page =
    pages.find((item) => item.index === activePage) ?? pages[0] ?? null;
  const pageIndex = page?.index ?? 0;
  const pageCount = pages.length;
  const scale = Math.min(3, Math.max(0.75, RENDER_SCALE * zoom));

  useEffect(() => {
    if (!page) {
      setPair(null);
      return;
    }
    const request = requestSeq.current + 1;
    requestSeq.current = request;
    const controller = new AbortController();
    const cached = baseRef.current;
    const base =
      cached &&
      cached.file === file &&
      cached.page === page.index &&
      cached.scale === scale
        ? cached.canvas
        : null;

    setLoading(true);
    setError("");
    void renderPagePreviews(file, page, entities, {
      scale,
      signal: controller.signal,
      base,
    })
      .then((next) => {
        if (request !== requestSeq.current || controller.signal.aborted) return;
        baseRef.current = {
          file,
          page: page.index,
          scale,
          canvas: next.base,
        };
        setPair(next);
      })
      .catch((err) => {
        if (request !== requestSeq.current || controller.signal.aborted) return;
        setError(
          err instanceof Error ? err.message : "Could not render this page.",
        );
      })
      .finally(() => {
        if (request === requestSeq.current) setLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [entities, file, page, scale]);

  const boxes = useMemo(
    () => boxesForPage(entities, pageIndex),
    [entities, pageIndex],
  );
  const sourceBoxes = boxes;
  const tokenBoxes = boxes.filter((box) => box.enabled);
  const manualRegions = (page?.images ?? []).filter(
    (region) => region.kind === "manual",
  );
  const faceRegions = (page?.images ?? []).filter(
    (region) => region.kind === "face",
  );
  const wordCount = (page?.text ?? []).filter((span) => span.text.trim()).length;

  function changePage(next: number) {
    const clamped = Math.min(Math.max(0, next), Math.max(0, pageCount - 1));
    if (clamped !== pageIndex) onPageChange(clamped);
  }

  function changeZoom(next: number) {
    setZoom(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next)));
  }

  function select(occurrenceId: string) {
    if (!busy) onSelectOccurrence?.(occurrenceId);
  }

  function pointFromEvent(event: ReactPointerEvent<HTMLDivElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    return {
      x: clamp01((event.clientX - bounds.left) / Math.max(1, bounds.width)),
      y: clamp01((event.clientY - bounds.top) / Math.max(1, bounds.height)),
    };
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (!manualMode || busy || !onAddManual) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = pointFromEvent(event);
    dragStart.current = point;
    setDraft({ x: point.x, y: point.y, width: 0, height: 0 });
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const start = dragStart.current;
    if (!start) return;
    const point = pointFromEvent(event);
    setDraft({
      x: Math.min(start.x, point.x),
      y: Math.min(start.y, point.y),
      width: Math.abs(point.x - start.x),
      height: Math.abs(point.y - start.y),
    });
  }

  function onPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const start = dragStart.current;
    dragStart.current = null;
    if (!start || !onAddManual) {
      setDraft(null);
      return;
    }
    const point = pointFromEvent(event);
    const rect = {
      x: Math.min(start.x, point.x),
      y: Math.min(start.y, point.y),
      width: Math.abs(point.x - start.x),
      height: Math.abs(point.y - start.y),
    };
    setDraft(null);
    if (rect.width < MIN_BOX || rect.height < MIN_BOX) return;
    onAddManual(rect);
  }

  function onPointerCancel() {
    dragStart.current = null;
    setDraft(null);
  }

  return (
    <section
      className="flex min-h-0 flex-col rounded-xl border border-line/60 bg-surface/40"
      aria-label="Page review"
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "ArrowLeft") {
          event.preventDefault();
          changePage(pageIndex - 1);
        } else if (event.key === "ArrowRight") {
          event.preventDefault();
          changePage(pageIndex + 1);
        } else if (event.key === "+" || event.key === "=") {
          event.preventDefault();
          changeZoom(zoom + ZOOM_STEP);
        } else if (event.key === "-") {
          event.preventDefault();
          changeZoom(zoom - ZOOM_STEP);
        }
      }}
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line/60 px-3 py-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-label="Previous page"
            disabled={busy || pageIndex <= 0}
            onClick={() => changePage(pageIndex - 1)}
            className="rounded-full border border-line/70 p-1 text-muted transition-colors hover:border-muted hover:text-fg disabled:opacity-30"
          >
            <ChevronLeft className="size-3.5" />
          </button>
          <span className="min-w-16 text-center text-[11px] tabular-nums text-muted">
            Page {pageCount === 0 ? 0 : pageIndex + 1} of {pageCount}
          </span>
          <button
            type="button"
            aria-label="Next page"
            disabled={busy || pageIndex >= pageCount - 1}
            onClick={() => changePage(pageIndex + 1)}
            className="rounded-full border border-line/70 p-1 text-muted transition-colors hover:border-muted hover:text-fg disabled:opacity-30"
          >
            <ChevronRight className="size-3.5" />
          </button>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-label="Zoom out"
            disabled={busy || zoom <= ZOOM_MIN}
            onClick={() => changeZoom(zoom - ZOOM_STEP)}
            className="rounded-full border border-line/70 p-1 text-muted transition-colors hover:border-muted hover:text-fg disabled:opacity-30"
          >
            <Minus className="size-3.5" />
          </button>
          <span
            className="min-w-11 text-center text-[11px] tabular-nums text-muted"
            aria-live="polite"
          >
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            aria-label="Zoom in"
            disabled={busy || zoom >= ZOOM_MAX}
            onClick={() => changeZoom(zoom + ZOOM_STEP)}
            className="rounded-full border border-line/70 p-1 text-muted transition-colors hover:border-muted hover:text-fg disabled:opacity-30"
          >
            <Plus className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label="Fit page"
            onClick={() => setZoom(1)}
            className="rounded-full border border-line/70 p-1 text-muted transition-colors hover:border-muted hover:text-fg"
          >
            <Maximize2 className="size-3.5" />
          </button>
        </div>
      </header>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 pt-2 text-[11px] text-faint">
        <span>
          <span className="text-fg">{wordCount}</span> text{" "}
          {wordCount === 1 ? "span" : "spans"}
        </span>
        <span>
          <span className="text-fg">{faceRegions.length}</span>{" "}
          {faceRegions.length === 1 ? "face" : "faces"}
        </span>
        <span>
          <span className="text-fg">{manualRegions.length}</span> manual{" "}
          {manualRegions.length === 1 ? "box" : "boxes"}
        </span>
        {pair && (
          <span>
            {pair.width} × {pair.height}
          </span>
        )}
        {loading && <span role="status">Rendering page…</span>}
      </div>

      {error && (
        <p
          role="alert"
          className="mx-3 mt-2 rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger"
        >
          {error}
        </p>
      )}

      {!page ? (
        <p className="px-3 py-6 text-center text-xs text-muted">
          No page geometry is available for this document.
        </p>
      ) : (
        <div className="grid gap-3 p-3 md:grid-cols-2">
          <PagePane
            title="Original"
            pageIndex={pageIndex}
            zoom={zoom}
            pair={pair}
            side="source"
            boxes={sourceBoxes}
            selectedOccurrenceId={selectedOccurrenceId}
            onSelect={select}
            busy={busy}
            manualMode={manualMode}
            draft={draft}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerCancel}
            regions={page.images}
          />
          <PagePane
            title="Anonymized"
            pageIndex={pageIndex}
            zoom={zoom}
            pair={pair}
            side="token"
            boxes={tokenBoxes}
            selectedOccurrenceId={selectedOccurrenceId}
            onSelect={select}
            busy={busy}
          />
        </div>
      )}

      {(onAddManual || manualRegions.length > 0) && (
        <div className="flex flex-wrap items-center gap-2 border-t border-line/60 px-3 py-2">
          {onAddManual && (
            <button
              type="button"
              aria-pressed={manualMode}
              disabled={busy}
              onClick={() => setManualMode((value) => !value)}
              className={`rounded-full border px-2.5 py-1 text-[11px] transition-colors disabled:opacity-40 ${
                manualMode
                  ? "border-lime/50 bg-lime/15 text-lime"
                  : "border-line/70 text-muted hover:border-muted hover:text-fg"
              }`}
            >
              {manualMode ? "Drawing manual box — click to stop" : "Add manual box"}
            </button>
          )}
          <span className="text-[11px] text-faint">
            {manualMode
              ? "Drag on the original page to cover a face, signature or other visual detail."
              : "Click a box on either page to highlight the same occurrence."}
          </span>
          {manualRegions.length > 0 && onRemoveManual && (
            <ul aria-label="Manual redaction boxes" className="flex flex-wrap gap-1.5">
              {manualRegions.map((region) => (
                <li key={region.id}>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onRemoveManual(region.id)}
                    title={`Remove ${region.label ?? "manual box"}`}
                    className="inline-flex items-center gap-1 rounded-full bg-raised/70 px-2 py-0.5 text-[11px] text-muted transition-colors hover:text-fg disabled:opacity-40"
                  >
                    {region.label ?? "Manual box"}
                    <span aria-hidden className="text-faint">
                      ×
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

function PagePane({
  title,
  pageIndex,
  zoom,
  pair,
  side,
  boxes,
  selectedOccurrenceId,
  onSelect,
  busy,
  manualMode = false,
  draft,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  regions = [],
}: {
  title: string;
  pageIndex: number;
  zoom: number;
  pair: PagePreviewPair | null;
  side: "source" | "token";
  boxes: Box[];
  selectedOccurrenceId: string | null;
  onSelect: (occurrenceId: string) => void;
  busy: boolean;
  manualMode?: boolean;
  draft?: Rect | null;
  onPointerDown?: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerMove?: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerUp?: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerCancel?: () => void;
  regions?: ImageRegion[];
}) {
  const preview = pair ? (side === "source" ? pair.original : pair.anonymized) : null;
  const interactive = Boolean(manualMode && onPointerDown);
  return (
    <section aria-label={`${title} page ${pageIndex + 1}`} className="min-w-0">
      <div className="mb-1 flex items-center justify-between gap-2 text-[10px] tracking-wide text-faint uppercase">
        <span>{title}</span>
        <span>
          {boxes.length} {boxes.length === 1 ? "box" : "boxes"}
        </span>
      </div>
      <div className="nice-scroll max-h-[58vh] overflow-auto rounded-lg border border-line/60 bg-raised/40">
        <div
          className="relative mx-auto"
          style={{ width: `${zoom * 100}%` }}
          aria-label={`${title} page ${pageIndex + 1} preview`}
        >
          {preview ? (
            <img
              src={preview.url}
              alt={`${title} page ${pageIndex + 1}`}
              className="block h-auto w-full select-none"
              draggable={false}
            />
          ) : (
            <div className="aspect-[3/4] w-full animate-pulse bg-raised" />
          )}

          {regions
            .filter((region) => region.kind !== "image")
            .map((region) => (
              <div
                key={region.id}
                aria-hidden
                title={region.label ?? region.kind}
                className={`pointer-events-none absolute border ${
                  region.kind === "face"
                    ? "border-amber-400/70"
                    : "border-lime/70"
                }`}
                style={imageBoxStyle(region.rect)}
              />
            ))}

          {boxes.map((box) => {
            const selected = selectedOccurrenceId === box.occurrence.id;
            const source = side === "source";
            const label = source
              ? `Select ${box.entity.value || box.entity.token} occurrence ${box.index} on page ${pageIndex + 1}`
              : `Select ${box.entity.token} occurrence ${box.index} on page ${pageIndex + 1}`;
            return (
              <button
                key={box.key}
                type="button"
                aria-label={label}
                aria-pressed={selected}
                disabled={busy}
                onClick={() => onSelect(box.occurrence.id)}
                title={
                  source
                    ? `${box.entity.value} · ${box.entity.kind} · ${box.entity.token}`
                    : `${box.entity.token} · ${box.entity.kind}`
                }
                className={`absolute rounded-sm border-2 transition-colors disabled:cursor-not-allowed ${
                  source
                    ? box.enabled
                      ? "border-lime/80 bg-lime/10 hover:bg-lime/25"
                      : "border-amber-400/80 bg-amber-400/10 hover:bg-amber-400/20"
                    : "border-lime/70 bg-lime/10 hover:bg-lime/25"
                } ${selected ? "ring-2 ring-fg ring-offset-1 ring-offset-bg" : ""}`}
                style={boxStyle(box.rect)}
              />
            );
          })}

          {draft && (
            <div
              aria-hidden
              className="pointer-events-none absolute border-2 border-lime bg-lime/20"
              style={boxStyle(draft)}
            />
          )}

          {interactive && (
            <div
              role="presentation"
              aria-label="Draw a manual redaction box"
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerCancel}
              className="absolute inset-0 z-10 cursor-crosshair touch-none select-none"
            />
          )}
        </div>
      </div>
    </section>
  );
}
