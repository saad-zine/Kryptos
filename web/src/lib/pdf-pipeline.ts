// Document analysis pipeline: PDF pages (embedded text + OCR where needed)
// and standalone images. This turns extraction into the shared page model,
// ready for detection, review and rendering.

import {
  documentSourceKind,
  type DocumentPage,
  type DocumentRecord,
  type Rect,
  type TextSpan,
} from "@/lib/document-model";
import { detectCanvasFaceRegions, detectImageFaceRegions } from "@/lib/document-image";
import { analyzePdf, type AnalyzedPdf } from "@/lib/pdf-analyzer";
import { ocrImageWords, ocrPdfPage } from "@/lib/ocr-geometry";
import { buildPageTextMap, type PageTextMap } from "./page-text.ts";

export { buildPageTextMap, textFromSpans, type PageTextMap, type PageTextSegment } from "./page-text.ts";

export type AnalyzeDocumentOptions = {
  minEmbeddedChars?: number;
  lang?: string;
  signal?: AbortSignal;
  onProgress?: (progress: {
    stage: "extracting" | "rendering" | "recognizing" | "mapping";
    page?: number;
    pages?: number;
    progress?: number;
  }) => void;
};

export type AnalyzedDocument = {
  sourceKind: "pdf" | "image";
  pageCount: number;
  pages: DocumentPage[];
  text: string;
  pageText: string[];
  pageMaps: PageTextMap[];
  textPageOffsets: { page: number; start: number; end: number }[];
};

type PdfRenderPage = {
  getViewport: (p: { scale: number }) => {
    width: number;
    height: number;
  };
  render: (params: {
    canvas: HTMLCanvasElement;
    viewport: unknown;
  }) => { promise: Promise<void> };
  cleanup?: () => void;
};

type PdfRenderDocument = {
  numPages: number;
  getPage: (pageNumber: number) => Promise<PdfRenderPage>;
};

type PdfRenderTask = {
  promise: Promise<PdfRenderDocument>;
  destroy: () => Promise<void>;
};

async function loadPdfForRender() {
  const pdfjs = await import("pdfjs-dist");
  const workerUrl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  return pdfjs;
}

function rectFromBbox(
  bbox: { x0: number; y0: number; x1: number; y1: number },
  width: number,
  height: number,
): Rect {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  return {
    x: Math.max(0, bbox.x0 / w),
    y: Math.max(0, bbox.y0 / h),
    width: Math.max(0, (bbox.x1 - bbox.x0) / w),
    height: Math.max(0, (bbox.y1 - bbox.y0) / h),
  };
}

function needsOcr(page: DocumentPage): boolean {
  if (page.kind === "scanned" || page.kind === "image") return true;
  if (page.kind === "mixed") {
    // A digital page with a large photo/scanned insert can contain text that
    // is not in the embedded text layer. Small icons and logos are skipped.
    // Face regions added later must not count as embedded-image area.
    const imageArea = page.images.reduce(
      (sum, image) =>
        image.kind === "image" ? sum + image.rect.width * image.rect.height : sum,
      0,
    );
    return imageArea >= 0.12;
  }
  return false;
}

const OCR_RENDER_SCALE = 2;
// Lower than OCR: enough pixels for passport/CV photos while keeping a
// whole-document face pass fast on long PDFs.
const FACE_SCAN_SCALE = 1.5;

async function renderPageCanvas(
  pdfPage: PdfRenderPage,
  scale: number,
): Promise<HTMLCanvasElement> {
  const viewport = pdfPage.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));
  await pdfPage.render({ canvas, viewport }).promise;
  return canvas;
}

function dedupeOcr(embedded: TextSpan[], ocr: TextSpan[]): TextSpan[] {
  return ocr.filter(
    (span) =>
      !embedded.some(
        (item) =>
          span.rect.x < item.rect.x + item.rect.width &&
          span.rect.x + span.rect.width > item.rect.x &&
          span.rect.y < item.rect.y + item.rect.height &&
          span.rect.y + span.rect.height > item.rect.y,
      ),
  );
}

export async function analyzeImageFile(
  file: File | Blob,
  options: AnalyzeDocumentOptions = {},
): Promise<AnalyzedDocument> {
  // Face detection runs alongside OCR and is best-effort. Text boxes and face
  // boxes are both stored as normalized page regions for the renderer.
  const facesPromise = detectImageFaceRegions(file);
  const result = await ocrImageWords(file, {
    lang: options.lang,
    signal: options.signal,
    onProgress: (progress) => {
      options.onProgress?.({
        stage: progress.stage === "recognizing" ? "recognizing" : "rendering",
        progress: progress.progress,
      });
    },
  });
  const faces = await facesPromise;
  const text: TextSpan[] = result.words
    .filter((word) => word.text.trim())
    .map((word) => ({
      text: word.text,
      rect: rectFromBbox(word.bbox, result.width, result.height),
      source: "ocr" as const,
      confidence: word.confidence,
    }));
  const page: DocumentPage = {
    index: 0,
    width: Math.max(1, result.width),
    height: Math.max(1, result.height),
    kind: text.length > 0 ? "scanned" : "image",
    text,
    images: faces,
  };
  const map = buildPageTextMap(text);
  const plain = map.text;
  return {
    sourceKind: "image",
    pageCount: 1,
    pages: [page],
    text: plain,
    pageText: [plain],
    pageMaps: [map],
    textPageOffsets: plain ? [{ page: 0, start: 0, end: plain.length }] : [],
  };
}

export async function analyzePdfFiles(
  file: File | Blob,
  options: AnalyzeDocumentOptions = {},
): Promise<AnalyzedDocument> {
  options.onProgress?.({ stage: "extracting" });
  const analyzed: AnalyzedPdf = await analyzePdf(file, {
    minEmbeddedChars: options.minEmbeddedChars,
    signal: options.signal,
    onProgress: (progress) =>
      options.onProgress?.({
        stage: "extracting",
        page: progress.page,
        pages: progress.pages,
      }),
  });
  const pdfjs = await loadPdfForRender();
  const data = new Uint8Array(await file.arrayBuffer());
  const task = pdfjs.getDocument({ data }) as unknown as PdfRenderTask;
  const pdf = await task.promise;
  const pages: DocumentPage[] = [];
  const pageTexts: string[] = [];
  const pageMaps: PageTextMap[] = [];

  try {
    for (const analyzedPage of analyzed.pages) {
      if (options.signal?.aborted) throw new DOMException("Cancelled.", "AbortError");
      const page: DocumentPage = {
        index: analyzedPage.index,
        width: analyzedPage.width,
        height: analyzedPage.height,
        rotation: analyzedPage.rotation,
        kind: analyzedPage.kind,
        text: analyzedPage.text,
        images: analyzedPage.images,
      };
      const wantsOcr = needsOcr(page);
      const pageNumber = analyzedPage.index + 1;

      options.onProgress?.({
        stage: "rendering",
        page: pageNumber,
        pages: analyzed.pageCount,
      });

      let pdfPage: PdfRenderPage | null = null;
      try {
        pdfPage = await pdf.getPage(pageNumber);
        const canvas = await renderPageCanvas(
          pdfPage,
          wantsOcr ? OCR_RENDER_SCALE : FACE_SCAN_SCALE,
        );
        try {
          if (wantsOcr) {
            options.onProgress?.({
              stage: "recognizing",
              page: pageNumber,
              pages: analyzed.pageCount,
            });
            const ocr = await ocrPdfPage(canvas, {
              lang: options.lang,
              signal: options.signal,
              onProgress: (progress) =>
                options.onProgress?.({
                  stage: "recognizing",
                  page: pageNumber,
                  pages: analyzed.pageCount,
                  progress: progress.progress,
                }),
            });
            const ocrSpans: TextSpan[] = ocr.words
              .filter((word) => word.text.trim())
              .map((word) => ({
                text: word.text,
                rect: rectFromBbox(word.bbox, canvas.width, canvas.height),
                source: "ocr" as const,
                confidence: word.confidence,
              }));
            const fresh = dedupeOcr(page.text, ocrSpans);
            page.text = [...page.text, ...fresh];
            if (page.kind === "digital" && fresh.length > 0) page.kind = "mixed";
            if (page.kind === "image" && fresh.length > 0) page.kind = "scanned";
            if (page.kind === "scanned" && fresh.length === 0) page.kind = "image";
          }

          // Face detection runs on the rendered page for both digital and
          // scanned PDFs. It is best-effort and never blocks text analysis.
          if (!options.signal?.aborted) {
            const faces = await detectCanvasFaceRegions(canvas);
            if (faces.length > 0) page.images = [...page.images, ...faces];
          }
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      } catch (error) {
        // Rasterizing for face scanning must not fail a page that already has
        // usable embedded text; OCR pages still surface render/OCR errors.
        if (wantsOcr) throw error;
      } finally {
        pdfPage?.cleanup?.();
      }

      if (options.signal?.aborted) throw new DOMException("Cancelled.", "AbortError");

      const map = buildPageTextMap(page.text);
      const plain = map.text;
      pages.push(page);
      pageTexts.push(plain);
      pageMaps.push(map);
    }
  } finally {
    await task.destroy().catch(() => undefined);
  }

  const text = pageTexts.filter(Boolean).join("\n\n");
  const textPageOffsets: AnalyzedDocument["textPageOffsets"] = [];
  let cursor = 0;
  pageTexts.forEach((pageText, index) => {
    if (!pageText) return;
    if (cursor > 0) cursor += 2;
    textPageOffsets.push({ page: index, start: cursor, end: cursor + pageText.length });
    cursor += pageText.length;
  });

  return {
    sourceKind: "pdf",
    pageCount: pages.length,
    pages,
    text,
    pageText: pageTexts,
    pageMaps,
    textPageOffsets,
  };
}

export function sourceKindFor(
  file: File | Blob,
  name?: string,
): "pdf" | "image" | "text" {
  if (file instanceof File) return documentSourceKind(file);
  const type = file.type.toLowerCase();
  const lower = (name ?? "").toLowerCase();
  if (type === "application/pdf" || lower.endsWith(".pdf")) return "pdf";
  if (type.startsWith("image/") || /\.(png|jpe?g|webp|bmp|gif|tiff?)$/.test(lower)) {
    return "image";
  }
  return "text";
}

/**
 * Rebuild an AnalyzedDocument from a persisted page list (History reload).
 * Page geometry and redaction boxes are preserved; the text map is rebuilt so
 * hit mapping works again. Empty spans (originals not retained) map to zero
 * characters, which keeps every box at the page origin.
 */
export function buildAnalyzedFromBundle(
  sourceKind: "pdf" | "image",
  pages: DocumentPage[],
): AnalyzedDocument {
  const pageTexts: string[] = [];
  const pageMaps: PageTextMap[] = [];
  for (const page of pages) {
    const map = buildPageTextMap(page.text);
    pageMaps.push(map);
    pageTexts.push(map.text);
  }
  const text = pageTexts.filter(Boolean).join("\n\n");
  const textPageOffsets: AnalyzedDocument["textPageOffsets"] = [];
  let cursor = 0;
  pageTexts.forEach((pageText, index) => {
    if (!pageText) return;
    if (cursor > 0) cursor += 2;
    textPageOffsets.push({ page: index, start: cursor, end: cursor + pageText.length });
    cursor += pageText.length;
  });
  return {
    sourceKind,
    pageCount: pages.length,
    pages,
    text,
    pageText: pageTexts,
    pageMaps,
    textPageOffsets,
  };
}

export async function analyzeDocument(
  file: File | Blob,
  options: AnalyzeDocumentOptions & { name?: string } = {},
): Promise<AnalyzedDocument> {
  const kind = sourceKindFor(file, options.name);
  if (kind === "pdf") return analyzePdfFiles(file, options);
  if (kind === "image") return analyzeImageFile(file, options);
  throw new Error("Only PDFs and images are handled by the document pipeline.");
}

export function makeRecordForAnalyzed(input: {
  id: string;
  name: string;
  file: File | Blob;
  sourceKind: "pdf" | "image" | "text";
  analysis: AnalyzedDocument;
  keepOriginal: boolean;
}): DocumentRecord {
  const now = Date.now();
  return {
    id: input.id,
    name: input.name,
    mime: input.file.type || "application/octet-stream",
    size: input.file.size,
    sourceKind: input.sourceKind,
    pageCount: input.analysis.pageCount,
    createdAt: now,
    updatedAt: now,
    status: "review",
    keepOriginal: input.keepOriginal,
    originalRetained: input.keepOriginal,
    hasOutput: false,
    entityCount: 0,
  };
}
