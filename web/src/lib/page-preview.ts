// Page raster previews for the Anonymize review workspace.
//
// Both the original and the anonymized pane are produced from one rasterized
// page. That keeps text boxes, OCR boxes and redaction patches in exactly the
// same geometry, whether the page came from a digital PDF, a scanned PDF or a
// standalone image. Previews are data URLs so React can render plain <img>
// elements; the canvas never has to be attached to the DOM.

import { loadImageFile } from "@/lib/blur";
import { drawRedactedPage } from "@/lib/document-render";
import type { DocumentEntity, DocumentPage } from "@/lib/document-model";

export type PagePreview = {
  url: string;
  width: number;
  height: number;
};

export type PagePreviewPair = {
  original: PagePreview;
  anonymized: PagePreview;
  /** Rasterized page without redactions, reusable while toggling detections. */
  base: HTMLCanvasElement;
  width: number;
  height: number;
};

export type PagePreviewOptions = {
  /** Raster scale. 1.5 gives a crisp preview without huge data URLs. */
  scale?: number;
  signal?: AbortSignal;
  /** Previously rasterized page. Reused so toggles do not reload the PDF. */
  base?: HTMLCanvasElement | null;
};

type PdfPageLike = {
  getViewport: (params: { scale: number }) => { width: number; height: number };
  render: (params: { canvas: HTMLCanvasElement; viewport: unknown }) => {
    promise: Promise<void>;
  };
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

function isPdf(file: Blob) {
  const name = file instanceof File ? file.name.toLowerCase() : "";
  return file.type === "application/pdf" || name.endsWith(".pdf");
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException("Cancelled.", "AbortError");
}

async function rasterizePdfPage(
  file: Blob,
  pageIndex: number,
  scale: number,
  signal?: AbortSignal,
): Promise<HTMLCanvasElement> {
  const pdfjs = await loadPdfjs();
  throwIfAborted(signal);
  const data = new Uint8Array(await file.arrayBuffer());
  const task = pdfjs.getDocument({ data }) as unknown as PdfTaskLike;
  const pdf = await task.promise;
  try {
    throwIfAborted(signal);
    const page = await pdf.getPage(pageIndex + 1);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    await page.render({ canvas, viewport }).promise;
    page.cleanup?.();
    throwIfAborted(signal);
    return canvas;
  } finally {
    await task.destroy().catch(() => undefined);
  }
}

async function rasterizeImagePage(
  file: Blob,
  scale: number,
  signal?: AbortSignal,
): Promise<HTMLCanvasElement> {
  throwIfAborted(signal);
  const image = await loadImageFile(file);
  throwIfAborted(signal);
  const naturalWidth = image.naturalWidth || image.width || 1;
  const naturalHeight = image.naturalHeight || image.height || 1;
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(naturalHeight * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D is unavailable.");
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function rasterizePage(
  file: Blob,
  pageIndex: number,
  scale: number,
  signal?: AbortSignal,
): Promise<HTMLCanvasElement> {
  return isPdf(file)
    ? rasterizePdfPage(file, pageIndex, scale, signal)
    : rasterizeImagePage(file, scale, signal);
}

function canvasToUrl(canvas: HTMLCanvasElement) {
  return canvas.toDataURL("image/jpeg", 0.9);
}

/**
 * Draw the reviewed selection over a rasterized page and return both panes.
 * The input canvas is never mutated, so the caller can cache it between toggles.
 */
export function pagePreviewsFromCanvas(
  base: HTMLCanvasElement,
  page: DocumentPage,
  entities: DocumentEntity[],
): PagePreviewPair {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, base.width);
  canvas.height = Math.max(1, base.height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D is unavailable.");
  ctx.drawImage(base, 0, 0);

  const original: PagePreview = {
    url: canvasToUrl(canvas),
    width: canvas.width,
    height: canvas.height,
  };

  drawRedactedPage(ctx, page.index, page, entities, new Set(), canvas.width, canvas.height);
  const anonymized: PagePreview = {
    url: canvasToUrl(canvas),
    width: canvas.width,
    height: canvas.height,
  };

  return {
    original,
    anonymized,
    base,
    width: canvas.width,
    height: canvas.height,
  };
}

export async function renderPagePreviews(
  file: Blob,
  page: DocumentPage,
  entities: DocumentEntity[],
  options: PagePreviewOptions = {},
): Promise<PagePreviewPair> {
  const scale = Math.min(3, Math.max(0.75, options.scale ?? 1.5));
  const base =
    options.base ?? (await rasterizePage(file, page.index, scale, options.signal));
  throwIfAborted(options.signal);
  return pagePreviewsFromCanvas(base, page, entities);
}
