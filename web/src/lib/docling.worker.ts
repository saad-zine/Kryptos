// Browser-side Docling worker (docling.rs-wasm + ONNX Runtime Web).
// Everything runs locally: the image never leaves the page, only the OCR
// models are fetched on first use and then kept in the local Cache Storage
// for offline use.

import * as ort from "onnxruntime-web/wasm";
import ortWasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import * as docling from "docling.rs-wasm";
import { fetchCachedBytes, fetchCachedText } from "./ocr/model-cache";
import { preprocessRgba, type RgbaImage } from "./ocr/preprocess";

const MODEL_BASE = "https://huggingface.co/pivozavrus/docling-rs-models/resolve/main/";
// PP-OCRv5 Latin recognition handles French accents (é, è, ç…) and European
// punctuation. The dictionary lives in the model's inference.yml.
const REC_MODEL_URL =
  "https://huggingface.co/PaddlePaddle/latin_PP-OCRv5_mobile_rec_onnx/resolve/main/inference.onnx";
const REC_CONFIG_URL =
  "https://huggingface.co/PaddlePaddle/latin_PP-OCRv5_mobile_rec_onnx/resolve/main/inference.yml";
// Guard against decoding an enormous source bitmap in the worker.
const MAX_RAW_EDGE = 4096;

type LayoutSession = {
  run: (data: Float32Array) => Promise<{
    logits: { data: Float32Array; dims: number[] };
    boxes: { data: Float32Array; dims: number[] };
  }>;
};

type RecSession = {
  run: (
    n: number,
    h: number,
    w: number,
    data: Float32Array,
  ) => Promise<{ data: Float32Array; dims: number[] }>;
};

type DetSession = {
  run: (h: number, w: number, data: Float32Array) => Promise<{ data: Float32Array; dims: number[] }>;
};

type Engine = {
  dict: string;
  layout: LayoutSession;
  rec: RecSession;
  detector: () => Promise<DetSession | null>;
};

export type DoclingPhase = "loading" | "recognizing";

type WorkerRequest =
  | { id: number; type: "image"; bytes: ArrayBuffer; name: string }
  | {
      id: number;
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

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (message: WorkerResponse) => void;
};

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

function post(message: WorkerResponse) {
  scope.postMessage(message);
}

// ---------------------------------------------------------------------------
// Model loading (cached locally for offline use)
// ---------------------------------------------------------------------------

// inference.yml stores the PP-OCR character dictionary as a YAML list
// (`character_dict:`), one scalar per line.
function parseDictionary(yml: string): string {
  const lines = yml.split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*character_dict:\s*$/.test(line));
  if (start < 0) throw new Error("Docling recognition dictionary not found in inference.yml.");

  const chars: string[] = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    const match = /^\s*-\s?(.*)$/.exec(line);
    if (!match) {
      if (line.trim() === "") continue;
      break;
    }
    const raw = match[1].trim();
    if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
      chars.push(raw.slice(1, -1).replace(/''/g, "'"));
    } else if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
      try {
        chars.push(JSON.parse(raw) as string);
      } catch {
        chars.push(raw.slice(1, -1));
      }
    } else {
      chars.push(raw);
    }
  }
  if (chars.length === 0) throw new Error("Docling recognition dictionary is empty.");
  return chars.join("\n");
}

async function createLayoutSession(model: Uint8Array): Promise<LayoutSession> {
  const session = await ort.InferenceSession.create(model, {
    executionProviders: ["wasm"],
    logSeverityLevel: 3,
  });
  return {
    run: async (data) => {
      const results = await session.run({
        pixel_values: new ort.Tensor("float32", data, [1, 3, 640, 640]),
      });
      const logits = results.logits;
      const boxes = results.pred_boxes;
      if (!logits || !boxes) throw new Error("Docling layout model returned unexpected outputs.");
      return {
        logits: { data: logits.data as Float32Array, dims: Array.from(logits.dims) },
        boxes: { data: boxes.data as Float32Array, dims: Array.from(boxes.dims) },
      };
    },
  };
}

async function createRecSession(model: Uint8Array): Promise<RecSession> {
  const session = await ort.InferenceSession.create(model, {
    executionProviders: ["wasm"],
    logSeverityLevel: 3,
  });
  return {
    run: async (n, h, w, data) => {
      const results = await session.run({
        [session.inputNames[0]]: new ort.Tensor("float32", data, [n, 3, h, w]),
      });
      const output = results[session.outputNames[0]];
      if (!output) throw new Error("Docling recognition model returned no output.");
      return { data: output.data as Float32Array, dims: Array.from(output.dims) };
    },
  };
}

async function createDetSession(model: Uint8Array): Promise<DetSession> {
  const session = await ort.InferenceSession.create(model, {
    executionProviders: ["wasm"],
    logSeverityLevel: 3,
  });
  return {
    run: async (h, w, data) => {
      const results = await session.run({
        [session.inputNames[0]]: new ort.Tensor("float32", data, [1, 3, h, w]),
      });
      const output = results[session.outputNames[0]];
      if (!output) throw new Error("Docling text detector returned no output.");
      return { data: output.data as Float32Array, dims: Array.from(output.dims) };
    },
  };
}

function loadDetector(): Promise<DetSession | null> {
  return fetchCachedBytes(`${MODEL_BASE}ocr_det.onnx`, "text detector model")
    .then((bytes) => createDetSession(bytes))
    .catch(() => null);
}

async function createEngine(): Promise<Engine> {
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = { wasm: ortWasmUrl };

  // Start the optional text detector download in the background while the
  // layout + recognition models finish loading.
  const detectorPromise = loadDetector();

  const [layoutModel, recModel, recConfig] = await Promise.all([
    fetchCachedBytes(`${MODEL_BASE}layout_heron_int8.onnx`, "layout model"),
    fetchCachedBytes(REC_MODEL_URL, "recognition model"),
    fetchCachedText(REC_CONFIG_URL, "recognition dictionary"),
  ]);

  const dict = parseDictionary(recConfig);
  const [layout, rec] = await Promise.all([
    createLayoutSession(layoutModel),
    createRecSession(recModel),
  ]);

  return {
    dict,
    layout,
    rec,
    detector: () =>
      Promise.race([
        detectorPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
      ]),
  };
}

let enginePromise: Promise<Engine> | null = null;

function getEngine(onLoading: () => void): Promise<Engine> {
  if (!enginePromise) {
    onLoading();
    enginePromise = createEngine().catch((error) => {
      enginePromise = null;
      throw error;
    });
  }
  return enginePromise;
}

// ---------------------------------------------------------------------------
// Page decoding + preprocessing
// ---------------------------------------------------------------------------

async function decodeImageBytes(bytes: ArrayBuffer): Promise<RgbaImage | null> {
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas === "undefined") {
    return null;
  }
  let bitmap: ImageBitmap | null = null;
  try {
    // `from-image` applies the EXIF orientation for phone photos.
    bitmap = await createImageBitmap(new Blob([bytes]), { imageOrientation: "from-image" });
    const longest = Math.max(bitmap.width, bitmap.height);
    const scale = longest > MAX_RAW_EDGE ? MAX_RAW_EDGE / longest : 1;
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, width, height);
    const image = ctx.getImageData(0, 0, width, height);
    return { data: image.data, width, height };
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}

async function runScan(
  engine: Engine,
  name: string,
  input: RgbaImage,
  scale: number,
): Promise<string> {
  const preprocessed = preprocessRgba(input);
  const converter = new docling.ScannedConverter(engine.dict);
  try {
    const detector = await engine.detector();
    if (detector) converter.setDetector(detector);
    const pixels = new Uint8Array(
      preprocessed.image.data.buffer,
      preprocessed.image.data.byteOffset,
      preprocessed.image.data.byteLength,
    );
    await converter.add_page(
      pixels,
      preprocessed.image.width,
      preprocessed.image.height,
      scale * preprocessed.resizeScale,
      engine.layout,
      engine.rec,
    );
    return converter.finish(name, "md", "placeholder");
  } finally {
    converter.free();
  }
}

async function scanPage(engine: Engine, request: Extract<WorkerRequest, { type: "scan" }>) {
  return runScan(
    engine,
    request.name,
    {
      data: new Uint8ClampedArray(request.pixels),
      width: request.width,
      height: request.height,
    },
    request.scale,
  );
}

async function imageRequest(
  engine: Engine,
  request: Extract<WorkerRequest, { type: "image" }>,
): Promise<string> {
  // Decode with the browser so EXIF orientation and preprocessing apply.
  const decoded = await decodeImageBytes(request.bytes);
  if (decoded) return runScan(engine, request.name, decoded, 1);
  // Formats the browser cannot decode still go to Docling's own decoder.
  return docling.convert_scanned_image(
    new Uint8Array(request.bytes),
    request.name,
    engine.dict,
    engine.layout,
    engine.rec,
    "md",
    "placeholder",
  );
}

// ---------------------------------------------------------------------------
// Requests (processed one at a time)
// ---------------------------------------------------------------------------

let activeId: number | null = null;

function status(phase: DoclingPhase) {
  if (activeId != null) post({ type: "status", id: activeId, phase });
}

async function processRequest(request: WorkerRequest) {
  activeId = request.id;
  try {
    const engine = await getEngine(() => status("loading"));
    status("recognizing");

    const text =
      request.type === "image"
        ? await imageRequest(engine, request)
        : await scanPage(engine, request);
    post({ type: "done", id: request.id, text });
  } catch (error) {
    post({ type: "error", id: request.id, message: errorMessage(error) });
  } finally {
    activeId = null;
  }
}

let chain: Promise<void> = Promise.resolve();

scope.onmessage = (event) => {
  const request = event.data;
  chain = chain.then(() => processRequest(request));
};
scope.postMessage({ type: "ready" });
