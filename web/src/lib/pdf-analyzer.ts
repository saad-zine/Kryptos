// PDF page analysis: embedded text with boxes, image regions and page kind.
//
// This module intentionally does not OCR. It reports whether a page has enough
// embedded text and where its raster images are, so the OCR pipeline can be
// added on top without redoing PDF parsing. Coordinates are normalized to the
// visible page (0..1) and already account for page rotation.

import type { ImageRegion, PageKind, Rect, TextSpan } from "@/lib/document-model";
import { clampRect } from "@/lib/document-model";
import { evaluateEmbeddedText } from "@/lib/ocr/pdf-text-quality";

type PdfTextItem = {
  str?: string;
  transform?: number[];
  width?: number;
  height?: number;
  hasEOL?: boolean;
};

type PdfViewport = {
  width: number;
  height: number;
  transform: number[];
  convertToViewportPoint: (x: number, y: number) => [number, number];
};

type PdfOperatorList = {
  fnArray: number[];
  argsArray: unknown[];
};

type PdfPage = {
  view: number[];
  rotate?: number;
  getViewport: (params: { scale: number }) => PdfViewport;
  getTextContent: () => Promise<{ items: (PdfTextItem | { type?: string })[] }>;
  getOperatorList: () => Promise<PdfOperatorList>;
  cleanup?: () => void;
};

type PdfDocument = {
  numPages: number;
  getPage: (pageNumber: number) => Promise<PdfPage>;
};

type PdfTask = {
  promise: Promise<PdfDocument>;
  destroy: () => Promise<void>;
};

type PdfjsModule = {
  GlobalWorkerOptions: { workerSrc: string };
  getDocument: (params: { data: Uint8Array }) => PdfTask;
  OPS: Record<string, number>;
};

export type AnalyzedPdfPage = {
  index: number;
  width: number;
  height: number;
  rotation: 0 | 90 | 180 | 270;
  kind: PageKind;
  text: TextSpan[];
  images: ImageRegion[];
  /** Joined readable text, kept for detection and preview. */
  plainText: string;
};

export type AnalyzedPdf = {
  pages: AnalyzedPdfPage[];
  pageCount: number;
};

export type PdfAnalysisOptions = {
  /** Minimum characters before a page is considered digital. */
  minEmbeddedChars?: number;
  signal?: AbortSignal;
  onProgress?: (progress: { page: number; pages: number }) => void;
};

const DEFAULT_MIN_EMBEDDED_CHARS = 24;

let pdfjsPromise: Promise<PdfjsModule> | null = null;

async function loadPdfjs(): Promise<PdfjsModule> {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const pdfjs = (await import("pdfjs-dist")) as unknown as PdfjsModule;
      const workerUrl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
      pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
      return pdfjs;
    })().catch((error) => {
      pdfjsPromise = null;
      throw error;
    });
  }
  return pdfjsPromise;
}

function mapRotation(value: number | undefined): 0 | 90 | 180 | 270 {
  const normalized = ((Math.round(value ?? 0) % 360) + 360) % 360;
  if (normalized === 90) return 90;
  if (normalized === 180) return 180;
  if (normalized === 270) return 270;
  return 0;
}

function isTextItem(item: PdfTextItem | { type?: string }): item is PdfTextItem {
  return typeof (item as PdfTextItem).str === "string";
}

function itemRect(item: PdfTextItem, viewport: PdfViewport): Rect | null {
  const str = item.str ?? "";
  if (!str.trim()) return null;
  const transform = Array.isArray(item.transform) ? item.transform : [];
  const x = Number(transform[4]);
  const y = Number(transform[5]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const width = Math.max(0, Number(item.width) || 0);
  const height = Math.max(0, Number(item.height) || 0);
  const [vx, vy] = viewport.convertToViewportPoint(x, y);
  // PDF coordinates are bottom-up; item transform y is the baseline. The
  // viewport conversion puts it at the bottom of the glyph box.
  const left = vx;
  const bottom = vy;
  const top = bottom - height;
  const px = Math.min(left, left + width);
  const py = Math.min(top, bottom);
  const pw = Math.max(1, Math.abs(width));
  const ph = Math.max(1, Math.abs(height));
  const vw = Math.max(1, viewport.width);
  const vh = Math.max(1, viewport.height);
  return clampRect({
    x: px / vw,
    y: py / vh,
    width: pw / vw,
    height: ph / vh,
  });
}

/**
 * PDF.js operator lists do not expose the page-space bbox of every image in a
 * stable way across versions. We use each displayed image's paint arguments
 * when a recognizable transform is present; otherwise the page still reports
 * "has images" through the operator list and the caller can deep-OCR it.
 */
function imageRectsFromOperators(
  ops: PdfOperatorList,
  pdfjs: PdfjsModule,
  viewport: PdfViewport,
  pageIndex: number,
): ImageRegion[] {
  const opsAny = pdfjs.OPS as Record<string, number>;
  const imageOps = new Set(
    [
      "paintImageXObject",
      "paintInlineImageXObject",
      "paintImageMaskXObject",
      "paintImageXObjectRepeat",
      "paintImageMaskXObjectRepeat",
      "paintJpegXObject",
    ]
      .map((name) => opsAny[name])
      .filter((value): value is number => typeof value === "number"),
  );
  const out: ImageRegion[] = [];
  let id = 0;
  for (let i = 0; i < ops.fnArray.length; i += 1) {
    if (!imageOps.has(ops.fnArray[i])) continue;
    const args = ops.argsArray[i];
    const matrix = findMatrix(args);
    if (!matrix) continue;
    const rect = matrixRect(matrix, viewport);
    if (!rect) continue;
    out.push({
      id: `image-${pageIndex}-${id++}`,
      rect,
      kind: "image",
    });
  }
  return out;
}

function findMatrix(args: unknown): number[] | null {
  if (!Array.isArray(args)) return null;
  for (const value of args) {
    if (Array.isArray(value) && value.length >= 6 && value.every((n) => typeof n === "number")) {
      return value.slice(0, 6) as number[];
    }
    if (typeof value === "object" && value !== null) {
      const nested = findMatrix(Object.values(value as Record<string, unknown>));
      if (nested) return nested;
    }
  }
  return null;
}

function matrixRect(matrix: number[], viewport: PdfViewport): Rect | null {
  const [a, b, c, d, e, f] = matrix;
  if (![a, b, c, d, e, f].every(Number.isFinite)) return null;
  const corners = [
    viewport.convertToViewportPoint(e, f),
    viewport.convertToViewportPoint(e + a, f + b),
    viewport.convertToViewportPoint(e + c, f + d),
    viewport.convertToViewportPoint(e + a + c, f + b + d),
  ];
  const xs = corners.map((point) => point[0]);
  const ys = corners.map((point) => point[1]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const width = Math.max(1, maxX - minX);
  const height = Math.max(1, maxY - minY);
  const vw = Math.max(1, viewport.width);
  const vh = Math.max(1, viewport.height);
  // Ignore slivers and transforms that look like page-sized background masks.
  if (width > vw * 0.98 && height > vh * 0.98) return null;
  return clampRect({
    x: minX / vw,
    y: minY / vh,
    width: width / vw,
    height: height / vh,
  });
}

export async function analyzePdf(
  file: File | Blob,
  options: PdfAnalysisOptions = {},
): Promise<AnalyzedPdf> {
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(await file.arrayBuffer());
  if (options.signal?.aborted) throw new DOMException("Analysis cancelled.", "AbortError");
  const task = pdfjs.getDocument({ data });
  const pdf = await task.promise;
  const minChars = options.minEmbeddedChars ?? DEFAULT_MIN_EMBEDDED_CHARS;
  const pages: AnalyzedPdfPage[] = [];

  try {
    for (let pageIndex = 0; pageIndex < pdf.numPages; pageIndex += 1) {
      if (options.signal?.aborted) {
        throw new DOMException("Analysis cancelled.", "AbortError");
      }
      options.onProgress?.({ page: pageIndex + 1, pages: pdf.numPages });
      const page = await pdf.getPage(pageIndex + 1);
      const viewport = page.getViewport({ scale: 1 });
      const rotation = mapRotation(page.rotate);
      const textContent = await page.getTextContent();
      const items = textContent.items.filter(isTextItem);
      // Judge the embedded layer on character/word quality, not just length:
      // a broken font mapping can produce plenty of replacement glyphs or
      // private-use codes. Unusable layers are discarded so the OCR path reads
      // the rendered page instead of masking real words with garbage boxes.
      const embedded = evaluateEmbeddedText(items);
      const text: TextSpan[] = [];
      if (embedded.quality.usable) {
        for (const item of items) {
          const rect = itemRect(item, viewport);
          const value = (item.str ?? "").trim();
          if (!rect || !value) continue;
          text.push({ text: value, rect, source: "embedded" });
        }
      }
      const plainText = embedded.quality.usable ? embedded.text : "";
      const textChars = plainText.replace(/\s+/g, "").length;

      let images: ImageRegion[] = [];
      try {
        const ops = await page.getOperatorList();
        images = imageRectsFromOperators(ops, pdfjs, viewport, pageIndex);
      } catch {
        images = [];
      }

      const hasText = embedded.quality.usable && textChars >= minChars;
      const hasImages = images.length > 0;
      let kind: PageKind;
      if (hasText && hasImages) kind = "mixed";
      else if (hasText) kind = "digital";
      else if (hasImages) kind = "scanned";
      else kind = "image";

      pages.push({
        index: pageIndex,
        width: viewport.width,
        height: viewport.height,
        rotation,
        kind,
        text,
        images,
        plainText,
      });
      page.cleanup?.();
    }
  } finally {
    await task.destroy().catch(() => undefined);
  }

  return { pages, pageCount: pdf.numPages };
}

export function pageText(page: AnalyzedPdfPage): string {
  return page.plainText;
}

export function fullDocumentText(analysis: AnalyzedPdf): string {
  return analysis.pages.map((page) => page.plainText).filter(Boolean).join("\n\n");
}
