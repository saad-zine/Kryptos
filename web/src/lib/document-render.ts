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

const TOKEN_FONT_STACK = 'system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif';

type Rgb = [number, number, number];

function readPixel(ctx: CanvasRenderingContext2D, x: number, y: number): Rgb | null {
  try {
    const px = ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data;
    return [px[0], px[1], px[2]];
  } catch {
    return null;
  }
}

/**
 * Pick the page colour around an entity box instead of trusting one pixel.
 * A redaction often sits next to a table rule, a coloured header or another
 * line of text; sampling a ring and taking the per-channel median ignores those
 * outliers and blends the replacement into the real page background.
 */
function backgroundAround(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  canvasWidth: number,
  canvasHeight: number,
): Rgb {
  const samples: Rgb[] = [];
  const push = (px: number, py: number) => {
    if (px < 0 || py < 0 || px >= canvasWidth || py >= canvasHeight) return;
    const value = readPixel(ctx, px, py);
    if (value) samples.push(value);
  };
  const gap = 6;
  for (const fraction of [0.06, 0.25, 0.5, 0.75, 0.94]) {
    push(x + width * fraction, y - gap);
    push(x + width * fraction, y + height + gap);
  }
  for (const fraction of [0.25, 0.5, 0.75]) {
    push(x - gap, y + height * fraction);
    push(x + width + gap, y + height * fraction);
  }
  if (samples.length === 0) return [255, 255, 255];
  const median = (channel: 0 | 1 | 2) => {
    const values = samples.map((sample) => sample[channel]).sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)];
  };
  return [median(0), median(1), median(2)];
}

function drawToken(
  ctx: CanvasRenderingContext2D,
  token: string,
  x: number,
  y: number,
  width: number,
  height: number,
  background: Rgb,
) {
  const maxWidth = Math.max(1, width - 1);
  // Match the size of the text being replaced: rect heights track the source
  // line height, so a heading gets a heading-sized fake and body copy gets
  // body-sized fakes. Shrink only when a longer surrogate would spill into a
  // neighbouring field; never overflow or shift into the field label.
  let size = Math.max(9, Math.min(height * 0.78, 68));
  const setFont = () => {
    ctx.font = `700 ${size}px ${TOKEN_FONT_STACK}`;
  };
  setFont();
  let measured = ctx.measureText(token).width;
  while (size > 8 && measured > maxWidth) {
    size -= 0.5;
    setFont();
    measured = ctx.measureText(token).width;
  }
  const luminance = (0.299 * background[0] + 0.587 * background[1] + 0.114 * background[2]) / 255;
  ctx.fillStyle = luminance < 0.52 ? "#f4f7ef" : "#0b1420";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(token, x, y + height / 2 + size * 0.04, maxWidth);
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

function colorDistance(a: Rgb, b: Rgb) {
  return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
}

/**
 * Measure how much empty page sits directly to the right of a redaction box
 * before the next glyph or rule. A longer fake may borrow that whitespace so
 * it can stay at the original font size instead of shrinking.
 */
function freeSpaceRight(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  background: Rgb,
  canvasWidth: number,
): number {
  const start = Math.round(x + width + 2);
  const limit = Math.min(canvasWidth - 1, start + Math.round(width * 0.65));
  if (limit <= start) return 0;
  const rows = [0.3, 0.5, 0.7].map((fraction) => Math.round(y + height * fraction));
  for (let px = start; px < limit; px += 1) {
    for (const py of rows) {
      const pixel = readPixel(ctx, px, py);
      if (pixel && colorDistance(pixel, background) > 70) {
        return Math.max(0, px - start - 1);
      }
    }
  }
  return limit - start;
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
    const boxX = Math.max(0, unionX);
    const boxY = Math.max(0, unionY);
    const boxWidth = Math.max(1, Math.min(canvasWidth - boxX, unionRight - unionX));
    const boxHeight = Math.max(1, Math.min(canvasHeight - boxY, unionBottom - unionY));
    const background = backgroundAround(
      ctx,
      boxX,
      boxY,
      boxWidth,
      boxHeight,
      canvasWidth,
      canvasHeight,
    );
    ctx.save();
    // Clear every glyph rect with the same sampled page colour so the
    // replacement reads as edited copy, not as a tinted highlight block.
    ctx.fillStyle = `rgb(${background[0]}, ${background[1]}, ${background[2]})`;
    for (const box of boxes) ctx.fillRect(box.x, box.y, box.width, box.height);
    const extraRight = freeSpaceRight(
      ctx,
      boxX,
      boxY,
      boxWidth,
      boxHeight,
      background,
      canvasWidth,
    );
    drawToken(ctx, item.label, boxX, boxY, boxWidth + extraRight, boxHeight, background);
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
