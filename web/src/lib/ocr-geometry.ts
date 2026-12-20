// OCR with word geometry.
//
// The old OCR helper only returns a text string. This module returns words with
// normalized bounding boxes so detected entities can be drawn back onto the
// page. It reuses the same Tesseract worker queue, so image/PDF OCR jobs do not
// fight over the shared worker.

import type { Rect } from "@/lib/document-model";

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

async function recognizeWithWords(
  image: File | Blob | HTMLCanvasElement | HTMLImageElement | ImageBitmap,
  lang: string,
  onProgress?: (progress: OcrGeometryProgress) => void,
): Promise<OcrGeometry> {
  const worker = await getWorker(lang);
  return enqueue(async () => {
    listener = (progress) => onProgress?.(progress);
    try {
      const [result, size] = await Promise.all([
        worker.recognize(image, {}, { blocks: true, text: true }),
        resolveImageSize(image),
      ]);
      const words = collectWords(result.data.blocks);
      return {
        text: result.data.text ?? "",
        words,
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
  options: { lang?: string; onProgress?: (progress: OcrGeometryProgress) => void } = {},
): Promise<OcrGeometry> {
  return recognizeWithWords(file, options.lang?.trim() || "eng+fra+ara", options.onProgress);
}

export async function ocrPdfPage(
  canvas: HTMLCanvasElement,
  options: { lang?: string; onProgress?: (progress: OcrGeometryProgress) => void } = {},
): Promise<OcrGeometry> {
  return recognizeWithWords(canvas, options.lang?.trim() || "eng+fra+ara", options.onProgress);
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
