// Live review preview for image documents.
//
// The canvas renders the same redaction pass as the exported PNG, so detected
// faces, OCR text boxes and manual boxes appear exactly as they will leave the
// browser. Dragging on the preview creates a manual region in page geometry.

import { ScanFace, Square, X } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { loadImageFile } from "@/lib/blur";
import type { DocumentEntity, DocumentPage, Rect } from "@/lib/document-model";
import { drawRedactedPage } from "@/lib/document-render";

type ImageReviewProps = {
  file: Blob;
  page: DocumentPage;
  entities: DocumentEntity[];
  disabled: string[];
  showOriginal?: boolean;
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
  showOriginal = false,
  busy = false,
  onAddManual,
  onRemoveManual,
}: ImageReviewProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const [draft, setDraft] = useState<Rect | null>(null);
  const [manualMode, setManualMode] = useState(false);
  const [error, setError] = useState("");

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
        if (!showOriginal) {
          drawRedactedPage(
            ctx,
            page.index,
            page,
            entities,
            new Set(disabled),
            canvas.width,
            canvas.height,
          );
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not render the image preview.");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [disabled, entities, file, page, showOriginal]);

  const faceCount = page.images.filter((region) => region.kind === "face").length;
  const manualRegions = page.images.filter((region) => region.kind === "manual");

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
    if (!manualMode || busy || showOriginal) return;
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
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-y-auto px-4 pb-5 md:px-6">
      {error && (
        <p role="alert" className="mx-auto max-w-md rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger">
          {error}
        </p>
      )}

      <div className="relative flex min-h-0 max-w-full items-center justify-center">
        <div className="relative max-w-full">
          <canvas
            ref={canvasRef}
            aria-label="Anonymized image preview"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerCancel}
            className={cn(
              "block max-h-[60vh] max-w-full rounded-lg border border-line/60 bg-raised",
              manualMode && "cursor-crosshair touch-none select-none",
            )}
          />
          {!showOriginal &&
            manualRegions.map((region) => (
              <div
                key={region.id}
                aria-hidden
                className="pointer-events-none absolute border border-lime/80"
                style={boxStyle(region.rect)}
              />
            ))}
          {!showOriginal && draft && (
            <div aria-hidden className="pointer-events-none absolute border-2 border-lime bg-lime/20" style={boxStyle(draft)} />
          )}
        </div>
      </div>

      <div className="flex items-center gap-1.5">
        <Tooltip label={manualMode ? "Stop drawing" : "Draw a box to cover something"}>
          <button
            type="button"
            aria-pressed={manualMode}
            aria-label={manualMode ? "Stop drawing redaction boxes" : "Draw a redaction box"}
            disabled={busy || showOriginal}
            onClick={() => setManualMode((value) => !value)}
            className={cn(
              "flex size-8 items-center justify-center rounded-full transition-colors disabled:opacity-40",
              manualMode ? "bg-lime/15 text-lime" : "text-muted hover:bg-raised hover:text-fg",
            )}
          >
            {manualMode ? <X className="size-3.5" aria-hidden /> : <Square className="size-3.5" aria-hidden />}
          </button>
        </Tooltip>
        {faceCount > 0 && (
          <Tooltip label="Faces are covered automatically">
            <span
              aria-label={`${faceCount} ${faceCount === 1 ? "face" : "faces"} covered automatically`}
              className="inline-flex h-8 items-center gap-1.5 px-2 text-[11px] tabular-nums text-faint"
            >
              <ScanFace className="size-3.5" aria-hidden />
              {faceCount}
            </span>
          </Tooltip>
        )}
      </div>

      {manualRegions.length > 0 && (
        <ul aria-label="Manual redaction boxes" className="flex max-w-full flex-wrap justify-center gap-1.5">
          {manualRegions.map((region) => (
            <li key={region.id}>
              <button
                type="button"
                disabled={busy}
                onClick={() => onRemoveManual(region.id)}
                title={`Remove ${region.label ?? "manual box"}`}
                className="inline-flex items-center gap-1.5 rounded-full bg-raised/70 px-2.5 py-1 text-[11px] text-muted transition-colors hover:text-fg disabled:opacity-40"
              >
                <span aria-hidden className="inline-block size-2 rounded-[3px]" style={{ background: PREVIEW_FILL }} />
                {region.label ?? "Box"}
                <X className="size-3 text-faint" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
