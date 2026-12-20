// Live review preview for image documents.
//
// The canvas renders the same redaction pass as the exported PNG, so detected
// faces, OCR text boxes and manual boxes appear exactly as they will leave the
// browser. Dragging on the preview creates a manual region in page geometry.

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { loadImageFile } from "@/lib/blur";
import type { DocumentEntity, DocumentPage, Rect } from "@/lib/document-model";
import { drawRedactedPage } from "@/lib/document-render";

type ImageReviewProps = {
  file: Blob;
  page: DocumentPage;
  entities: DocumentEntity[];
  disabled: string[];
  busy?: boolean;
  onAddManual: (rect: Rect) => void;
  onRemoveManual: (regionId: string) => void;
};

const MIN_BOX = 0.01;
const PREVIEW_FILL = "rgba(15, 23, 42, 0.96)";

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

export function ImageReview({
  file,
  page,
  entities,
  disabled,
  busy = false,
  onAddManual,
  onRemoveManual,
}: ImageReviewProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const [draft, setDraft] = useState<Rect | null>(null);
  const [manualMode, setManualMode] = useState(false);
  const [error, setError] = useState("");
  const [dimensions, setDimensions] = useState("");

  useEffect(() => {
    let cancelled = false;
    const canvas = canvasRef.current;
    if (!canvas) return;
    setError("");
    void (async () => {
      try {
        const image = await loadImageFile(file);
        if (cancelled) return;
        const width = Math.max(1, image.naturalWidth);
        const height = Math.max(1, image.naturalHeight);
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Canvas 2D is unavailable.");
        ctx.drawImage(image, 0, 0, width, height);
        drawRedactedPage(
          ctx,
          page.index,
          page,
          entities,
          new Set(disabled),
          canvas.width,
          canvas.height,
        );
        setDimensions(`${width} × ${height}`);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not render the image preview.");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [disabled, entities, file, page]);

  const faceCount = page.images.filter((region) => region.kind === "face").length;
  const manualRegions = page.images.filter((region) => region.kind === "manual");
  const wordCount = page.text.filter((span) => span.text.trim()).length;
  const empty = wordCount === 0 && faceCount === 0 && manualRegions.length === 0;

  function pointFromEvent(event: ReactPointerEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const bounds = canvas.getBoundingClientRect();
    return {
      x: clamp01((event.clientX - bounds.left) / Math.max(1, bounds.width)),
      y: clamp01((event.clientY - bounds.top) / Math.max(1, bounds.height)),
    };
  }

  function onPointerDown(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (!manualMode || busy) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = pointFromEvent(event);
    dragStart.current = point;
    setDraft({ x: point.x, y: point.y, width: 0, height: 0 });
  }

  function onPointerMove(event: ReactPointerEvent<HTMLCanvasElement>) {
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

  function onPointerUp(event: ReactPointerEvent<HTMLCanvasElement>) {
    const start = dragStart.current;
    dragStart.current = null;
    if (!start) return;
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
    <div className="flex min-h-0 flex-1 flex-col px-6 pb-6">
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-faint">
        <span>
          <span className="text-fg">{wordCount}</span> text {wordCount === 1 ? "word" : "words"}
        </span>
        <span>
          <span className="text-fg">{faceCount}</span>{" "}
          {faceCount === 1 ? "face" : "faces"} covered
        </span>
        <span>
          <span className="text-fg">{manualRegions.length}</span> manual{" "}
          {manualRegions.length === 1 ? "box" : "boxes"}
        </span>
        {dimensions && <span>{dimensions}</span>}
      </div>

      {empty && (
        <p
          role="status"
          className="mb-3 rounded-lg bg-raised/60 px-3 py-2 text-[12px] text-muted"
        >
          No text or faces detected. The downloaded PNG is a clean re-encoded copy with EXIF
          metadata stripped. Add a manual box if something visual still needs covering.
        </p>
      )}
      {error && (
        <p role="alert" className="mb-3 rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger">
          {error}
        </p>
      )}

      <div className="relative mx-auto max-w-full">
        <canvas
          ref={canvasRef}
          aria-label="Anonymized image preview"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          className={`block max-h-[58vh] max-w-full rounded-lg border border-line/60 bg-raised ${
            manualMode ? "cursor-crosshair touch-none select-none" : ""
          }`}
        />
        {manualRegions.map((region) => (
          <div
            key={region.id}
            aria-hidden
            className="pointer-events-none absolute border border-lime/80"
            style={boxStyle(region.rect)}
          />
        ))}
        {draft && (
          <div
            aria-hidden
            className="pointer-events-none absolute border-2 border-lime bg-lime/20"
            style={boxStyle(draft)}
          />
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-pressed={manualMode}
          disabled={busy}
          onClick={() => setManualMode((value) => !value)}
          className={`rounded-full border px-3 py-1 text-[12px] transition-colors disabled:opacity-40 ${
            manualMode
              ? "border-lime/50 bg-lime/15 text-lime"
              : "border-line/70 text-muted hover:border-muted hover:text-fg"
          }`}
        >
          {manualMode ? "Drawing manual box — click to stop" : "Add manual box"}
        </button>
        <span className="text-[11px] text-faint">
          {manualMode
            ? "Drag on the preview to cover a face, signature or other visual detail."
            : "Faces are covered automatically; add a box for anything missed."}
        </span>
      </div>

      {manualRegions.length > 0 && (
        <ul aria-label="Manual redaction boxes" className="mt-2 flex flex-wrap gap-1.5">
          {manualRegions.map((region) => (
            <li key={region.id}>
              <button
                type="button"
                disabled={busy}
                onClick={() => onRemoveManual(region.id)}
                title={`Remove ${region.label ?? "manual box"}`}
                className="inline-flex items-center gap-1 rounded-full bg-raised/70 px-2 py-0.5 text-[11px] text-muted transition-colors hover:text-fg disabled:opacity-40"
              >
                <span className="inline-block size-2 rounded-sm" style={{ background: PREVIEW_FILL }} />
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
  );
}
