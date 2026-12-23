// Client for the Docling OCR worker. Docling (docling.rs-wasm) and ONNX
// Runtime Web run inside a Web Worker so inference never blocks the UI, and
// the document never leaves the browser.

export type DoclingPhase = "loading" | "recognizing";

type PendingTask = {
  resolve: (text: string) => void;
  reject: (error: Error) => void;
  onPhase?: (phase: DoclingPhase) => void;
};

type WorkerMessage =
  | { type: "image"; bytes: ArrayBuffer; name: string }
  | {
      type: "scan";
      pixels: ArrayBuffer;
      width: number;
      height: number;
      scale: number;
      name: string;
    };

type WorkerResponse =
  | { type: "ready" }
  | { type: "status"; id: number; phase: DoclingPhase }
  | { type: "done"; id: number; text: string }
  | { type: "error"; id: number; message: string };

let workerPromise: Promise<Worker> | null = null;
let activeWorker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, PendingTask>();
let queue: Promise<unknown> = Promise.resolve();

export function abortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("OCR cancelled.", "AbortError") as unknown as Error;
  }
  const error = new Error("OCR cancelled.");
  error.name = "AbortError";
  return error;
}

export function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: string }).name === "AbortError";
}

function failAll(message: string) {
  const error = new Error(message);
  for (const task of Array.from(pending.values())) task.reject(error);
  pending.clear();
}

function getWorker(): Promise<Worker> {
  if (!workerPromise) {
    const promise = new Promise<Worker>((resolve, reject) => {
      const worker = new Worker(new URL("./docling.worker.ts", import.meta.url), {
        type: "module",
      });
      let ready = false;

      const fail = (message: string) => {
        if (!ready) {
          ready = true;
          reject(new Error(message));
        }
        failAll(message);
        worker.terminate();
        if (activeWorker === worker) activeWorker = null;
        if (workerPromise === promise) workerPromise = null;
      };

      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        const message = event.data;
        if (message.type === "ready") {
          if (!ready) {
            ready = true;
            activeWorker = worker;
            resolve(worker);
          }
          return;
        }
        const task = pending.get(message.id);
        if (!task) return;
        if (message.type === "status") {
          task.onPhase?.(message.phase);
          return;
        }
        pending.delete(message.id);
        if (message.type === "done") task.resolve(markdownToText(message.text));
        else task.reject(new Error(message.message));
      };
      worker.onerror = (event) => {
        fail(event.message || "Docling OCR worker failed to start.");
      };
      worker.onmessageerror = () => {
        fail("Docling OCR worker sent an unreadable message.");
      };
    });
    workerPromise = promise;
  }
  return workerPromise;
}

function terminateWorker(worker: Worker | null) {
  if (!worker) return;
  worker.terminate();
  if (activeWorker === worker) activeWorker = null;
  if (workerPromise) {
    const promise = workerPromise;
    workerPromise = null;
    // If a replacement worker is already being created, leave it alone; only
    // discard the promise that belonged to the terminated worker.
    void promise
      .then((current) => {
        if (current !== worker && activeWorker !== current) current.terminate();
      })
      .catch(() => undefined);
  }
}

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
}

function request(
  message: WorkerMessage,
  transfer: Transferable[],
  onPhase?: (phase: DoclingPhase) => void,
  signal?: AbortSignal,
): Promise<string> {
  return enqueue(
    () =>
      new Promise<string>((resolve, reject) => {
        if (signal?.aborted) {
          reject(abortError());
          return;
        }
        const id = nextId++;
        let settled = false;
        // True once the message was posted to the worker (wasm may be running).
        let sent = false;

        const cleanup = () => {
          signal?.removeEventListener("abort", onAbort);
        };
        const succeed = (text: string) => {
          if (settled) return;
          settled = true;
          pending.delete(id);
          cleanup();
          resolve(text);
        };
        const fail = (error: Error) => {
          if (settled) return;
          settled = true;
          pending.delete(id);
          cleanup();
          reject(error);
        };
        // Aborting a task that was already posted must stop the wasm run;
        // terminating the worker is the only way to interrupt synchronous
        // Docling/ONNX work. The next request spawns a fresh worker.
        const onAbort = () => {
          const wasSent = sent;
          fail(abortError());
          if (wasSent) terminateWorker(activeWorker);
        };

        const task: PendingTask = {
          resolve: succeed,
          reject: fail,
          onPhase,
        };
        pending.set(id, task);
        signal?.addEventListener("abort", onAbort, { once: true });

        getWorker()
          .then((worker) => {
            if (settled || !pending.has(id)) return;
            try {
              sent = true;
              worker.postMessage({ ...message, id }, transfer);
            } catch (error) {
              fail(error instanceof Error ? error : new Error("Couldn't start Docling OCR."));
            }
          })
          .catch((error) => {
            fail(error instanceof Error ? error : new Error("Couldn't start Docling OCR."));
          });
      }),
  );
}

/**
 * Run Docling OCR on an encoded image (PNG/JPEG/WebP/…) entirely in the
 * browser. Returns plain text extracted from the document.
 */
export function doclingImage(
  bytes: ArrayBuffer,
  name: string,
  onPhase?: (phase: DoclingPhase) => void,
  signal?: AbortSignal,
): Promise<string> {
  return request({ type: "image", bytes, name }, [bytes], onPhase, signal);
}

/**
 * Run Docling's scanned-page pipeline on an RGBA bitmap (an HTML canvas
 * `ImageData` buffer). `scale` is pixels per PDF point; pass 1 for a
 * standalone image.
 */
export function doclingPage(
  pixels: ArrayBuffer,
  width: number,
  height: number,
  scale: number,
  name: string,
  onPhase?: (phase: DoclingPhase) => void,
  signal?: AbortSignal,
): Promise<string> {
  return request(
    { type: "scan", pixels, width, height, scale, name },
    [pixels],
    onPhase,
    signal,
  );
}

/**
 * Docling exports Markdown; the rest of the app works on plain text, so drop
 * headings/list markers/emphasis and image placeholders before returning.
 */
export function markdownToText(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];

  for (let line of lines) {
    line = line.replace(/<!--[\s\S]*?-->/g, "");
    if (/^\s*```/.test(line)) continue;
    // Markdown table separator rows.
    if (/^\s*\|?[\s:|-]+\|?\s*$/.test(line) && line.includes("-")) continue;
    // Docling image placeholders (e.g. "[Image 1]") are not document text.
    const beforeImages = line;
    line = line.replace(/!\[[^\]]*\]\([^)]*\)/g, "");
    line = line.replace(/\[Image\s*\d+\s*\]/gi, "");
    line = line.replace(/^\s*Image\s*\d+\s*$/i, "");
    if (line.trim() === "" && beforeImages.trim() !== "") continue;

    line = line.replace(/^\s{0,3}#{1,6}\s+/, "");
    line = line.replace(/^\s*>\s?/, "");
    line = line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, "");
    line = line.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
    if (line.includes("|")) line = line.replace(/\s*\|\s*/g, " ").trim();
    line = line.replace(/\*\*([^*]+)\*\*/g, "$1");
    line = line.replace(/__([^_]+)__/g, "$1");
    line = line.replace(/(^|[^*])\*([^*]+)\*/g, "$1$2");
    line = line.replace(/`([^`]+)`/g, "$1");
    out.push(line.replace(/\s+$/g, ""));
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
