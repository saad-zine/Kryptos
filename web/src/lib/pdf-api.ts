// Optional client for the local Python anonymisation API (src/anonymizer/api).
// Sends the uploaded image/PDF to the service and returns the PDF blob plus
// the status headers. The PDF text layer is raw OCR text (not anonymised);
// only faces are blurred.

import { IS_DESKTOP } from "@/lib/desktop";
import { isImageFile, isPdfFile } from "@/lib/ocr";

const DEFAULT_API_URL = IS_DESKTOP ? "http://127.0.0.1:8765" : "http://localhost:8000";
const configured = import.meta.env.VITE_ANONYMIZER_API_URL;

export const ANONYMIZER_API_URL = (
  typeof configured === "string" && configured.trim() ? configured.trim() : DEFAULT_API_URL
).replace(/\/$/, "");

export type PdfSummary = {
  status: string;
  pages: number;
  faces: number;
  entities: number;
  unresolved: number;
  textAnonymized: boolean;
  warnings: string[];
};

export type PdfAnonymizationResult = {
  blob: Blob;
  filename: string;
  summary: PdfSummary;
};

export function isPdfApiFile(file: File) {
  return isImageFile(file) || isPdfFile(file);
}

function numberHeader(headers: Headers, name: string): number {
  const value = Number(headers.get(name) ?? "0");
  return Number.isFinite(value) ? value : 0;
}

export async function anonymizeToPdf(
  file: File,
  opts?: { signal?: AbortSignal },
): Promise<PdfAnonymizationResult> {
  const body = new FormData();
  body.append("file", file);

  let response: Response;
  try {
    response = await fetch(`${ANONYMIZER_API_URL}/analyze`, {
      method: "POST",
      body,
      signal: opts?.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new Error(
      IS_DESKTOP
        ? "Kryptos Local's document engine isn't responding yet. It may still be starting up - wait a moment and try again."
        : `Couldn't reach the PDF anonymisation service at ${ANONYMIZER_API_URL}. ` +
            "Start it with: uv run --extra api uvicorn anonymizer.api.app:app --port 8000",
    );
  }

  if (!response.ok) {
    let detail = "";
    try {
      const payload = (await response.json()) as {
        detail?: string | { message?: string };
      };
      if (typeof payload?.detail === "string") detail = payload.detail;
      else if (payload?.detail && typeof payload.detail.message === "string") {
        detail = payload.detail.message;
      }
    } catch {
      // Non-JSON error body: fall back to the HTTP status below.
    }
    throw new Error(detail || `The PDF service answered with status ${response.status}.`);
  }

  const blob = await response.blob();
  const rawWarnings = response.headers.get("X-Anonymizer-Warnings") ?? "";
  let warnings: string[] = [];
  try {
    warnings = decodeURIComponent(rawWarnings).split("; ").filter(Boolean);
  } catch {
    warnings = [];
  }

  const disposition = response.headers.get("Content-Disposition") ?? "";
  const filename = /filename="([^"]+)"/.exec(disposition)?.[1] ?? "anonymized.pdf";

  return {
    blob,
    filename,
    summary: {
      status: response.headers.get("X-Anonymizer-Status") ?? "unknown",
      pages: numberHeader(response.headers, "X-Anonymizer-Pages"),
      faces: numberHeader(response.headers, "X-Anonymizer-Faces"),
      entities: numberHeader(response.headers, "X-Anonymizer-Entities"),
      unresolved: numberHeader(response.headers, "X-Anonymizer-Unresolved"),
      textAnonymized: response.headers.get("X-Anonymizer-Text-Anonymized") === "true",
      warnings,
    },
  };
}
