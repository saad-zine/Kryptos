// Render the reviewed selection back to an anonymized PDF or image.
//
// Pages are rasterized so the original text layer, annotations and hidden
// payloads never survive into the output. Each enabled entity occurrence gets
// an opaque padded box plus its token. The PDF is rebuilt from the rendered
// pages with fresh metadata.

import { PDFDocument } from "pdf-lib";
import type { DocumentEntity, DocumentPage, EntityOccurrence, Rect } from "@/lib/document-model";
import type { AnalyzedDocument } from "@/lib/pdf-pipeline";

export type RenderProgress = {
  stage: "rendering" | "redacting" | "assembling";
  page?: number;
  pages?: number;
};

export type RenderOptions = {
  /** Tokens switched off in the review UI. */
  disabled?: string[];
  /** Rasterization scale for PDF pages. 2 = ~144 DPI. */
  scale?: number;
  signal?: AbortSignal;
  onProgress?: (progress: RenderProgress) => void;
};

export type RenderedDocument = {
  blob: Blob;
  mime: string;
  pageCount: number;
};

const PADDING_PX = 3;
const MIN_FONT_PX = 6;
const JPEG_QUALITY = 0.9;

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

function occurrenceEnabled(occurrence: EntityOccurrence, disabled: Set<string>, token: string) {
  return occurrence.enabled && !disabled.has(token);
}

function enabledOccurrences(
  pageIndex: number,
  entities: DocumentEntity[],
  disabled: Set<string>,
): { label: string; rects: Rect[] }[] {
  const out: { label: string; rects: Rect[] }[] = [];
  for (const entity of entities) {
    if (disabled.has(entity.token)) continue;
    for (const occurrence of entity.occurrences) {
      if (occurrence.page !== pageIndex) continue;
      if (!occurrenceEnabled(occurrence, disabled, entity.token)) continue;
      if (occurrence.rects.length === 0) continue;
      out.push({
        label: entity.replacement?.trim() || entity.token,
        rects: occurrence.rects,
      });
    }
  }
  return out;
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Could not export the redacted page."));
      },
      type,
      quality,
    );
  });
}

function drawToken(
  ctx: CanvasRenderingContext2D,
  token: string,
  x: number,
  y: number,
  width: number,
  height: number,
) {
  // Pick a readable font size that fits the redacted box without spilling into
  // neighboring content. If the token is long, it shrinks down to a floor.
  let size = Math.max(MIN_FONT_PX, Math.min(height * 0.72, 13));
  ctx.font = `600 ${size}px ui-sans-serif, system-ui, sans-serif`;
  while (size > MIN_FONT_PX && ctx.measureText(token).width > width - 2) {
    size -= 0.5;
    ctx.font = `600 ${size}px ui-sans-serif, system-ui, sans-serif`;
  }
  ctx.fillStyle = "#14532d";
  ctx.textBaseline = "middle";
  ctx.fillText(token, x + 1, y + height / 2, Math.max(1, width - 2));
}

function pixelateRegion(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  canvasWidth: number,
  canvasHeight: number,
) {
  if (typeof document === "undefined" || !ctx.canvas) {
    ctx.save();
    ctx.fillStyle = "rgba(15, 23, 42, 0.96)";
    ctx.fillRect(x, y, width, height);
    ctx.restore();
    return;
  }

  const rx = Math.max(0, Math.floor(x));
  const ry = Math.max(0, Math.floor(y));
  const rw = Math.min(canvasWidth - rx, Math.ceil(width));
  const rh = Math.min(canvasHeight - ry, Math.ceil(height));
  if (rw < 2 || rh < 2) return;

  // Coarse mosaic size proportional to region size so small and large faces
  // both get cleanly anonymized with pixels instead of a solid blue box.
  const block = Math.max(8, Math.round(Math.min(rw, rh) / 9));
  const sw = Math.max(2, Math.round(rw / block));
  const sh = Math.max(2, Math.round(rh / block));

  // Off-DOM contexts (SSR/tests) have no canvas source to mosaic: cover solid.
  if (typeof document === "undefined" || !ctx.canvas || typeof ctx.drawImage !== "function") {
    ctx.save();
    ctx.fillStyle = "rgba(15, 23, 42, 0.96)";
    ctx.fillRect(rx, ry, rw, rh);
    ctx.restore();
    return;
  }

  const temp = document.createElement("canvas");
  temp.width = sw;
  temp.height = sh;
  const tctx = temp.getContext("2d");
  if (!tctx) return;
  tctx.imageSmoothingEnabled = true;
  tctx.drawImage(ctx.canvas, rx, ry, rw, rh, 0, 0, sw, sh);

  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(temp, 0, 0, sw, sh, rx, ry, rw, rh);
  ctx.restore();
}

function expandBoxes(
  rects: Rect[],
  canvasWidth: number,
  canvasHeight: number,
) {
  // Give the redaction a little breathing room around glyph boxes so descenders
  // and anti-aliased edges don't survive at the boundary.
  return rects.map((rect) => ({
    x: rect.x * canvasWidth - PADDING_PX,
    y: rect.y * canvasHeight - PADDING_PX,
    width: rect.width * canvasWidth + PADDING_PX * 2,
    height: rect.height * canvasHeight + PADDING_PX * 2,
  }));
}

export function drawRedactedPage(
  ctx: CanvasRenderingContext2D,
  pageIndex: number,
  page: DocumentPage,
  entities: DocumentEntity[],
  disabled: Set<string>,
  canvasWidth: number,
  canvasHeight: number,
) {
  // Sample the page background next to each box so redaction patches blend in
  // instead of leaving white rectangles on tinted or scanned pages.
  const backgroundAt = (x: number, y: number, w: number, h: number) => {
    try {
      const sampleX = Math.max(0, Math.min(canvasWidth - 1, Math.round(x + w + 3)));
      const sampleY = Math.max(0, Math.min(canvasHeight - 1, Math.round(y + h / 2)));
      const pixel = ctx.getImageData(sampleX, sampleY, 1, 1).data;
      return `rgb(${pixel[0]}, ${pixel[1]}, ${pixel[2]})`;
    } catch {
      return "#ffffff";
    }
  };
  for (const item of enabledOccurrences(pageIndex, entities, disabled)) {
    const boxes = expandBoxes(item.rects, canvasWidth, canvasHeight);
    if (boxes.length === 0) continue;
    let unionX = Infinity;
    let unionY = Infinity;
    let unionRight = -Infinity;
    let unionBottom = -Infinity;
    for (const box of boxes) {
      unionX = Math.min(unionX, box.x);
      unionY = Math.min(unionY, box.y);
      unionRight = Math.max(unionRight, box.x + box.width);
      unionBottom = Math.max(unionBottom, box.y + box.height);
    }
    ctx.save();
    for (const box of boxes) {
      ctx.fillStyle = backgroundAt(box.x, box.y, box.width, box.height);
      ctx.fillRect(box.x, box.y, box.width, box.height);
    }
    const x = Math.max(0, unionX);
    const y = Math.max(0, unionY);
    const width = Math.max(1, Math.min(canvasWidth - x, unionRight - unionX));
    const height = Math.max(1, Math.min(canvasHeight - y, unionBottom - unionY));
    drawToken(ctx, item.label, x, y, width, height);
    ctx.restore();
  }

  // Face/manual regions already attached to the page (image-only path):
  // pixelate the region so it looks clean and removes identifying detail.
  for (const region of page.images) {
    if (region.kind === "image") continue;
    pixelateRegion(
      ctx,
      region.rect.x * canvasWidth - PADDING_PX,
      region.rect.y * canvasHeight - PADDING_PX,
      region.rect.width * canvasWidth + PADDING_PX * 2,
      region.rect.height * canvasHeight + PADDING_PX * 2,
      canvasWidth,
      canvasHeight,
    );
  }
}

export type RedactedPdfPage = {
  jpeg: Uint8Array;
  width: number;
  height: number;
};

/**
 * Assemble a fresh image-only PDF from rendered page JPEGs. No original text,
 * metadata, annotations or attachments are ever copied: every page is an
 * embedded raster and document info is reset to fixed empty/Kryptos values.
 */
export async function assembleRedactedPdf(
  pages: RedactedPdfPage[],
): Promise<Uint8Array> {
  const out = await PDFDocument.create();
  out.setTitle("");
  out.setAuthor("");
  out.setSubject("");
  out.setKeywords([]);
  out.setCreator("Kryptos");
  out.setProducer("Kryptos");
  for (const page of pages) {
    const width = Math.max(1, page.width);
    const height = Math.max(1, page.height);
    const image = await out.embedJpg(page.jpeg);
    const outPage = out.addPage([width, height]);
    outPage.drawImage(image, { x: 0, y: 0, width, height });
  }
  return out.save();
}

async function renderPdf(
  source: File | Blob,
  analysis: AnalyzedDocument,
  entities: DocumentEntity[],
  options: RenderOptions,
): Promise<RenderedDocument> {
  const pdfjs = await loadPdfjs();
  const scale = options.scale ?? 2;
  const disabled = new Set(options.disabled ?? []);
  const data = new Uint8Array(await source.arrayBuffer());
  const task = pdfjs.getDocument({ data }) as unknown as PdfTaskLike;
  const pdf = await task.promise;
  const renderedPages: RedactedPdfPage[] = [];

  try {
    for (let index = 0; index < pdf.numPages; index += 1) {
      if (options.signal?.aborted) throw new DOMException("Cancelled.", "AbortError");
      options.onProgress?.({ stage: "rendering", page: index + 1, pages: pdf.numPages });
      const pdfPage = await pdf.getPage(index + 1);
      const viewport = pdfPage.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.ceil(viewport.width));
      canvas.height = Math.max(1, Math.ceil(viewport.height));
      await pdfPage.render({ canvas, viewport }).promise;

      options.onProgress?.({ stage: "redacting", page: index + 1, pages: pdf.numPages });
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Canvas 2D is unavailable.");
      const page = analysis.pages[index];
      if (page) {
        drawRedactedPage(ctx, index, page, entities, disabled, canvas.width, canvas.height);
      }

      const jpeg = await canvasToBlob(canvas, "image/jpeg", JPEG_QUALITY);
      const pageWidth = page?.width || viewport.width / scale;
      const pageHeight = page?.height || viewport.height / scale;
      renderedPages.push({
        jpeg: new Uint8Array(await jpeg.arrayBuffer()),
        width: pageWidth,
        height: pageHeight,
      });
      pdfPage.cleanup?.();
    }
    options.onProgress?.({ stage: "assembling" });
    const bytes = await assembleRedactedPdf(renderedPages);
    const blob = new Blob([bytes as unknown as BlobPart], { type: "application/pdf" });
    return { blob, mime: "application/pdf", pageCount: pdf.numPages };
  } finally {
    await task.destroy().catch(() => undefined);
  }
}

async function loadImage(source: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(source);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function renderImage(
  source: File | Blob,
  analysis: AnalyzedDocument,
  entities: DocumentEntity[],
  options: RenderOptions,
): Promise<RenderedDocument> {
  const disabled = new Set(options.disabled ?? []);
  const image = await loadImage(source);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, image.naturalWidth);
  canvas.height = Math.max(1, image.naturalHeight);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D is unavailable.");
  options.onProgress?.({ stage: "rendering", page: 1, pages: 1 });
  ctx.drawImage(image, 0, 0);
  options.onProgress?.({ stage: "redacting", page: 1, pages: 1 });
  const page = analysis.pages[0];
  if (page) {
    drawRedactedPage(ctx, 0, page, entities, disabled, canvas.width, canvas.height);
  }
  const png = await canvasToBlob(canvas, "image/png");
  return { blob: png, mime: "image/png", pageCount: 1 };
}

export async function renderDocumentOutput(
  source: File | Blob,
  analysis: AnalyzedDocument,
  entities: DocumentEntity[],
  options: RenderOptions = {},
): Promise<RenderedDocument> {
  if (analysis.sourceKind === "pdf") return renderPdf(source, analysis, entities, options);
  return renderImage(source, analysis, entities, options);
}
