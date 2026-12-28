// Local OCR: images and scanned PDFs are read on this device with Docling
// (docling.rs-wasm + ONNX Runtime Web inside a Web Worker). Only the OCR
// models are downloaded on first use (then cached offline); the document
// never leaves the browser.

import { abortError, doclingImage, doclingPage, type DoclingPhase } from "@/lib/docling";
import type { TextSpan } from "@/lib/document-model";
import { evaluateEmbeddedText, type EmbeddedTextItem } from "@/lib/ocr/pdf-text-quality";
import { buildPageTextMap } from "@/lib/page-text";

// pdf.js renders scanned pages at 2 px per PDF point, matching Docling's
// coordinate contract and keeping page bitmaps small enough for a Web Worker.
const PDF_RASTER_SCALE = 2;
// Guard against enormous canvases on very large pages or images. The worker
// preprocessing further normalizes the size (upscaling small screenshots).
const MAX_CANVAS_EDGE = 4096;

const OCR_IMAGE_EXTENSIONS = [
  "png",
  "jpg",
  "jpeg",
  "webp",
  "bmp",
  "gif",
  "tif",
  "tiff",
];

export const OCR_EXTENSIONS = [...OCR_IMAGE_EXTENSIONS, "pdf"];

export type OcrStage = "loading" | "extracting" | "rendering" | "recognizing";

export type OcrProgress = {
  stage: OcrStage;
  progress: number;
  page?: number;
  pages?: number;
};

export type OcrOptions = {
  // Kept for API compatibility. Docling uses the Latin PP-OCR model, which
  // covers French, English and other European languages out of the box.
  lang?: string;
  onProgress?: (progress: OcrProgress) => void;
  signal?: AbortSignal;
};

function extension(file: File) {
  return file.name.split(".").pop()?.toLowerCase() ?? "";
}

export function isImageFile(file: File) {
  return (
    OCR_IMAGE_EXTENSIONS.includes(extension(file)) ||
    (file.type.startsWith("image/") && !file.type.includes("svg"))
  );
}

export function isPdfFile(file: File) {
  return extension(file) === "pdf" || file.type === "application/pdf";
}

export function isOcrFile(file: File) {
  return isImageFile(file) || isPdfFile(file);
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw abortError();
}

function stageFor(phase: DoclingPhase): OcrStage {
  return phase === "loading" ? "loading" : "recognizing";
}

function rgbaOf(image: ImageData): ArrayBuffer {
  return image.data.buffer as ArrayBuffer;
}

async function imageText(file: File, options: OcrOptions = {}) {
  const { onProgress, signal } = options;
  throwIfAborted(signal);
  onProgress?.({ stage: "loading", progress: 0 });
  const phase = (p: DoclingPhase) =>
    onProgress?.({
      stage: stageFor(p),
      progress: p === "loading" ? 0 : 0.5,
    });

  // Decode through a canvas when the browser can: this applies the EXIF
  // orientation, lets the worker preprocess pixels directly and gives Docling
  // the RGBA buffer without a second image decode inside wasm.
  const page = await fileToPage(file);
  throwIfAborted(signal);
  const text = page
    ? await doclingPage(page.pixels, page.width, page.height, 1, file.name, phase, signal)
    : await doclingImage(await file.arrayBuffer(), file.name, phase, signal);

  onProgress?.({ stage: "recognizing", progress: 1 });
  return text;
}

async function fileToPage(file: File) {
  let bitmap: ImageBitmap;
  try {
    // `from-image` applies EXIF orientation for phone photos (no sideways
    // pages reaching OCR).
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    // Formats the browser can't decode still go to Docling's image decoder.
    return null;
  }

  try {
    const sourceWidth = bitmap.width;
    const sourceHeight = bitmap.height;
    if (sourceWidth === 0 || sourceHeight === 0) return null;

    const longest = Math.max(sourceWidth, sourceHeight);
    const scale = longest > MAX_CANVAS_EDGE ? MAX_CANVAS_EDGE / longest : 1;
    const width = Math.max(1, Math.round(sourceWidth * scale));
    const height = Math.max(1, Math.round(sourceHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, width, height);
    const image = ctx.getImageData(0, 0, width, height);
    return { pixels: rgbaOf(image), width, height };
  } finally {
    bitmap.close();
  }
}

type EmbeddedViewport = {
  width: number;
  height: number;
  convertToViewportPoint?: (x: number, y: number) => [number, number];
};

type PdfItemsPage = {
  getViewport: (options: { scale: number }) => EmbeddedViewport;
  getTextContent: () => Promise<{ items: (EmbeddedTextItem | undefined)[] }>;
};

type PdfDocument = {
  numPages: number;
  getPage: (page: number) => Promise<
    PdfItemsPage & {
      render: (params: {
        canvas: HTMLCanvasElement;
        viewport: { width: number; height: number };
      }) => { promise: Promise<void> };
      cleanup?: () => void;
    }
  >;
};

type PositionedEmbeddedItem = EmbeddedTextItem & {
  transform?: number[];
  width?: number;
  height?: number;
};

/**
 * Rebuild embedded PDF text in reading order (lines grouped by vertical
 * position, spans left to right), matching the document pipeline. Joining
 * every item with spaces lets NER merge values across line and column
 * boundaries ("Morocco Client", "Nadia Bennani Bank").
 */
function layoutEmbeddedText(
  items: readonly (EmbeddedTextItem | undefined)[],
  viewport: EmbeddedViewport,
): string {
  const convert = viewport.convertToViewportPoint;
  if (!convert) return "";
  const vw = Math.max(1, viewport.width);
  const vh = Math.max(1, viewport.height);
  const toPoint = (x: number, y: number) => viewport.convertToViewportPoint!(x, y);
  const spans: TextSpan[] = [];
  for (const item of items) {
    if (!item || typeof item.str !== "string") continue;
    const value = item.str.trim();
    if (!value) continue;
    const positioned = item as PositionedEmbeddedItem;
    const transform = Array.isArray(positioned.transform) ? positioned.transform : [];
    const x = Number(transform[4]);
    const y = Number(transform[5]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const [vx, vy] = toPoint(x, y);
    const width = Math.max(0, Number(positioned.width) || 0);
    const height = Math.max(0, Number(positioned.height) || 0);
    spans.push({
      text: value,
      rect: {
        x: Math.min(vx, vx + width) / vw,
        y: (vy - height) / vh,
        width: Math.max(1, Math.abs(width)) / vw,
        height: Math.max(1, Math.abs(height)) / vh,
      },
      source: "embedded",
    });
  }
  return spans.length > 0 ? buildPageTextMap(spans).text : "";
}

type PdfHandle = {
  document: PdfDocument;
  destroy: () => Promise<void>;
};

async function loadPdf(file: File): Promise<PdfHandle> {
  const pdfjs = await import("pdfjs-dist");
  const workerUrl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

  const data = new Uint8Array(await file.arrayBuffer());
  const task = pdfjs.getDocument({ data });
  const document = (await task.promise) as unknown as PdfDocument;
  return { document, destroy: () => task.destroy() };
}

async function pdfText(file: File, options: OcrOptions = {}) {
  const { onProgress, signal } = options;
  throwIfAborted(signal);
  const { document: pdf, destroy } = await loadPdf(file);
  const pages: string[] = [];

  try {
    for (let index = 1; index <= pdf.numPages; index += 1) {
      throwIfAborted(signal);
      const at = (fraction: number) => ({
        progress: fraction,
        page: index,
        pages: pdf.numPages,
      });
      onProgress?.({ stage: "extracting", ...at((index - 1) / pdf.numPages) });
      const page = await pdf.getPage(index);

      // Judge the embedded layer on character/word quality, not just length:
      // a corrupt font mapping can produce plenty of garbage characters.
      const items = (await page.getTextContent()).items as (EmbeddedTextItem | undefined)[];
      const embedded = evaluateEmbeddedText(items.filter((item): item is EmbeddedTextItem => Boolean(item)));
      if (embedded.quality.usable) {
        const layout = layoutEmbeddedText(items, page.getViewport({ scale: 1 }));
        pages.push(layout || embedded.text);
        onProgress?.({ stage: "extracting", ...at(index / pdf.numPages) });
        page.cleanup?.();
        continue;
      }

      throwIfAborted(signal);
      onProgress?.({ stage: "rendering", ...at((index - 1) / pdf.numPages) });
      const base = page.getViewport({ scale: 1 });
      const longestEdge = Math.max(base.width, base.height);
      let scale = PDF_RASTER_SCALE;
      if (longestEdge > 0) scale = Math.min(scale, MAX_CANVAS_EDGE / longestEdge);
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.ceil(viewport.width));
      canvas.height = Math.max(1, Math.ceil(viewport.height));
      await page.render({ canvas, viewport }).promise;
      page.cleanup?.();

      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new Error("Couldn't render that PDF page.");
      const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const pixels = rgbaOf(image);
      const width = canvas.width;
      const height = canvas.height;
      // Release the backing store before OCR runs on the worker.
      canvas.width = 0;
      canvas.height = 0;

      const scanned = await doclingPage(
        pixels,
        width,
        height,
        scale,
        `${file.name} page ${index}`,
        (phase) =>
          onProgress?.({
            stage: stageFor(phase),
            progress: (index - 1 + (phase === "loading" ? 0.1 : 0.6)) / pdf.numPages,
            page: index,
            pages: pdf.numPages,
          }),
        signal,
      );
      pages.push(scanned.trim());
      onProgress?.({ stage: "recognizing", ...at(index / pdf.numPages) });
    }
  } finally {
    await destroy();
  }

  return pages.filter(Boolean).join("\n\n");
}

export async function ocrFile(file: File, options: OcrOptions = {}) {
  if (isPdfFile(file)) return pdfText(file, options);
  return imageText(file, options);
}

export function ocrStageLabel(stage: OcrStage, page?: number, pages?: number) {
  switch (stage) {
    case "loading":
      return "Preparing OCR";
    case "extracting":
      return pages ? `Reading page ${page} of ${pages}` : "Reading PDF";
    case "rendering":
      return pages ? `Rendering page ${page} of ${pages}` : "Rendering PDF";
    case "recognizing":
      return pages ? `Reading text on page ${page} of ${pages}` : "Reading text";
  }
}
