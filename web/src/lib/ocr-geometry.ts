// OCR with word geometry.
//
// The old OCR helper only returns a text string. This module returns words with
// normalized bounding boxes so detected entities can be drawn back onto the
// page. It reuses the same Tesseract worker queue, so image/PDF OCR jobs do not
// fight over the shared worker.

import type { Rect } from "@/lib/document-model";
import {
  mapPreprocessBox,
  preprocessRgba,
  preprocessTransform,
  type PreprocessTransform,
  type RgbaImage,
} from "@/lib/ocr/preprocess";

// Cap the decoded source bitmap before preprocessing; preprocessRgba then
// resizes to its own OCR-friendly edge limits.
const MAX_SOURCE_EDGE = 4096;

export type OcrWord = {
  text: string;
  bbox: { x0: number; y0: number; x1: number; y1: number };
  confidence: number;
};

export type OcrGeometry = {
  text: string;
  words: OcrWord[];
  width: number;
  height: number;
  confidence: number;
};

export type OcrGeometryProgress = {
  stage: "loading" | "recognizing";
  progress: number;
};

type TesseractWord = {
  text?: string;
  confidence?: number;
  bbox?: { x0: number; y0: number; x1: number; y1: number };
};

type TesseractBlock = {
  paragraphs?: { lines?: { words?: TesseractWord[] }[] }[];
};

type TesseractResult = {
  data: {
    text?: string;
    confidence?: number;
    blocks?: TesseractBlock[] | null;
  };
};

type TesseractWorker = {
  recognize: (
    image: unknown,
    options?: unknown,
    output?: { blocks?: boolean; text?: boolean },
  ) => Promise<TesseractResult>;
  setParameters?: (params: Record<string, unknown>) => Promise<unknown>;
  terminate: () => Promise<unknown>;
};

let workerPromise: Promise<TesseractWorker> | null = null;
let workerKey = "";
let listener: ((progress: OcrGeometryProgress) => void) | null = null;
let queue: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
}

function mapStatus(status: string, progress: number): OcrGeometryProgress {
  return {
    stage: status.includes("recognizing") ? "recognizing" : "loading",
    progress,
  };
}

async function getWorker(lang: string): Promise<TesseractWorker> {
  if (!workerPromise || workerKey !== lang) {
    const { createWorker } = await import("tesseract.js");
    if (workerPromise) {
      const stale = workerPromise;
      workerPromise = null;
      void stale.then((worker) => worker.terminate()).catch(() => undefined);
    }
    workerKey = lang;
    const candidates = fallbackLanguages(lang);
    workerPromise = (async () => {
      let lastError: unknown = null;
      for (const candidate of candidates) {
        try {
          const worker = (await createWorker(candidate, 1, {
            logger: (message: { status: string; progress: number }) => {
              listener?.(mapStatus(message.status, message.progress));
            },
          })) as unknown as TesseractWorker;
          return worker;
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError ?? new Error("Could not start OCR.");
    })().catch((error) => {
      workerPromise = null;
      workerKey = "";
      throw error;
    });
  }
  return workerPromise;
}

function fallbackLanguages(lang: string): string[] {
  const candidates = [lang, "eng+fra", "eng"].filter(Boolean);
  return [...new Set(candidates)];
}

function collectWords(blocks: TesseractBlock[] | null | undefined): OcrWord[] {
  const words: OcrWord[] = [];
  for (const block of blocks ?? []) {
    for (const paragraph of block.paragraphs ?? []) {
      for (const line of paragraph.lines ?? []) {
        for (const word of line.words ?? []) {
          const text = (word.text ?? "").trim();
          const bbox = word.bbox;
          if (!text || !bbox) continue;
          words.push({
            text,
            bbox,
            confidence: Math.max(0, Math.min(1, (word.confidence ?? 0) / 100)),
          });
        }
      }
    }
  }
  return words;
}

function imageSizeSync(image: unknown): { width: number; height: number } | null {
  if (typeof HTMLCanvasElement !== "undefined" && image instanceof HTMLCanvasElement) {
    return { width: image.width, height: image.height };
  }
  if (typeof HTMLImageElement !== "undefined" && image instanceof HTMLImageElement) {
    return { width: image.naturalWidth, height: image.naturalHeight };
  }
  if (typeof ImageBitmap !== "undefined" && image instanceof ImageBitmap) {
    return { width: image.width, height: image.height };
  }
  return null;
}

async function resolveImageSize(image: unknown): Promise<{ width: number; height: number }> {
  const known = imageSizeSync(image);
  if (known) return { width: Math.max(1, known.width), height: Math.max(1, known.height) };
  if (image instanceof Blob) {
    if (typeof createImageBitmap === "function") {
      try {
        const bitmap = await createImageBitmap(image);
        const size = { width: Math.max(1, bitmap.width), height: Math.max(1, bitmap.height) };
        bitmap.close?.();
        return size;
      } catch {
        /* fall through to the img element */
      }
    }
    if (typeof Image !== "undefined" && typeof URL !== "undefined") {
      const url = URL.createObjectURL(image);
      try {
        const img = new Image();
        img.src = url;
        await img.decode();
        return { width: Math.max(1, img.naturalWidth), height: Math.max(1, img.naturalHeight) };
      } catch {
        /* fall through */
      } finally {
        URL.revokeObjectURL(url);
      }
    }
  }
  return { width: 1, height: 1 };
}

type PreparedOcrImage = {
  canvas: HTMLCanvasElement;
  transform: PreprocessTransform;
};

function createCanvas(width: number, height: number): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, width);
  canvas.height = Math.max(1, height);
  return canvas;
}

function sourceCanvasOf(
  image: File | Blob | HTMLCanvasElement | HTMLImageElement | ImageBitmap,
  width: number,
  height: number,
): { canvas: HTMLCanvasElement; rgba: RgbaImage } | null {
  const canvas = createCanvas(width, height);
  if (!canvas) return null;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  try {
    context.drawImage(image as CanvasImageSource, 0, 0, width, height);
  } catch {
    return null;
  }
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
  return {
    canvas,
    rgba: { data: pixels.data, width: canvas.width, height: canvas.height },
  };
}

async function decodeImageSource(
  image: File | Blob | HTMLImageElement | ImageBitmap,
): Promise<{ canvas: HTMLCanvasElement; rgba: RgbaImage } | null> {
  // Prefer createImageBitmap with EXIF orientation so phone photos arrive
  // upright before preprocessing.
  if (typeof createImageBitmap === "function" && (image instanceof Blob || image instanceof ImageBitmap)) {
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap =
        image instanceof ImageBitmap
          ? image
          : await createImageBitmap(image, { imageOrientation: "from-image" });
      const longest = Math.max(bitmap.width, bitmap.height);
      const scale = longest > MAX_SOURCE_EDGE ? MAX_SOURCE_EDGE / longest : 1;
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      return sourceCanvasOf(bitmap, width, height);
    } catch {
      /* fall back to an <img> element or raw Tesseract decode */
    } finally {
      if (bitmap && bitmap !== image) bitmap.close?.();
    }
  }
  if (image instanceof Blob && typeof Image !== "undefined" && typeof URL !== "undefined") {
    const url = URL.createObjectURL(image);
    try {
      const element = new Image();
      element.src = url;
      await element.decode();
      const longest = Math.max(element.naturalWidth, element.naturalHeight);
      const scale = longest > MAX_SOURCE_EDGE ? MAX_SOURCE_EDGE / longest : 1;
      const width = Math.max(1, Math.round(element.naturalWidth * scale));
      const height = Math.max(1, Math.round(element.naturalHeight * scale));
      const result = sourceCanvasOf(element, width, height);
      if (result) return result;
    } catch {
      /* fall through */
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  return sourceCanvasOf(
    image as HTMLImageElement | ImageBitmap,
    Math.max(1, imageSizeSync(image)?.width ?? 0),
    Math.max(1, imageSizeSync(image)?.height ?? 0),
  );
}

/**
 * Decode, orient and preprocess an OCR source into a canvas. Returns null
 * when decoding isn't possible (Tesseract then reads the original file).
 */
async function prepareForOcr(
  image: File | Blob | HTMLCanvasElement | HTMLImageElement | ImageBitmap,
): Promise<PreparedOcrImage | null> {
  try {
    const source =
      image instanceof HTMLCanvasElement
        ? sourceCanvasOf(image, image.width, image.height)
        : await decodeImageSource(image);
    if (!source || source.rgba.width === 0 || source.rgba.height === 0) return null;
    const result = preprocessRgba(source.rgba);
    const transform = preprocessTransform(
      { width: source.rgba.width, height: source.rgba.height },
      result,
    );
    const canvas = createCanvas(result.image.width, result.image.height);
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return null;
    const pixels = context.createImageData(result.image.width, result.image.height);
    pixels.data.set(result.image.data);
    context.putImageData(pixels, 0, 0);
    return { canvas, transform };
  } catch {
    return null;
  }
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw new DOMException("OCR cancelled.", "AbortError");
  }
}

async function recognizeWithWords(
  image: File | Blob | HTMLCanvasElement | HTMLImageElement | ImageBitmap,
  lang: string,
  onProgress?: (progress: OcrGeometryProgress) => void,
  signal?: AbortSignal,
): Promise<OcrGeometry> {
  throwIfAborted(signal);
  const worker = await getWorker(lang);
  throwIfAborted(signal);
  const prepared = await prepareForOcr(image);
  throwIfAborted(signal);
  return enqueue(async () => {
    throwIfAborted(signal);
    listener = (progress) => onProgress?.(progress);
    try {
      const result = await worker.recognize(
        prepared?.canvas ?? image,
        {},
        { blocks: true, text: true },
      );
      throwIfAborted(signal);
      const rawWords = collectWords(result.data.blocks);
      if (prepared) {
        const { transform } = prepared;
        return {
          text: result.data.text ?? "",
          words: rawWords.map((word) => ({
            ...word,
            bbox: mapPreprocessBox(word.bbox, transform),
          })),
          width: transform.sourceWidth,
          height: transform.sourceHeight,
          confidence: Math.max(0, Math.min(1, (result.data.confidence ?? 0) / 100)),
        };
      }
      const size = await resolveImageSize(image);
      return {
        text: result.data.text ?? "",
        words: rawWords,
        width: size.width,
        height: size.height,
        confidence: Math.max(0, Math.min(1, (result.data.confidence ?? 0) / 100)),
      };
    } finally {
      listener = null;
    }
  });
}

export async function ocrImageWords(
  file: File | Blob,
  options: {
    lang?: string;
    onProgress?: (progress: OcrGeometryProgress) => void;
    signal?: AbortSignal;
  } = {},
): Promise<OcrGeometry> {
  return recognizeWithWords(
    file,
    options.lang?.trim() || "eng+fra+ara",
    options.onProgress,
    options.signal,
  );
}

export async function ocrPdfPage(
  canvas: HTMLCanvasElement,
  options: {
    lang?: string;
    onProgress?: (progress: OcrGeometryProgress) => void;
    signal?: AbortSignal;
  } = {},
): Promise<OcrGeometry> {
  return recognizeWithWords(
    canvas,
    options.lang?.trim() || "eng+fra+ara",
    options.onProgress,
    options.signal,
  );
}

/** Convert a word bbox to a normalized rect on the OCR source image. */
export function wordRect(word: OcrWord, width: number, height: number): Rect {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  return {
    x: Math.max(0, word.bbox.x0 / w),
    y: Math.max(0, word.bbox.y0 / h),
    width: Math.max(0, (word.bbox.x1 - word.bbox.x0) / w),
    height: Math.max(0, (word.bbox.y1 - word.bbox.y0) / h),
  };
}
