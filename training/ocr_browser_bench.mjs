// Node runner for the browser OCR pipeline benchmark.
//
// Runs the exact Tesseract.js build the web app ships against raw RGBA page
// buffers prepared by training/ocr_browser_bench.py. In "preprocessed" mode it
// runs the same web/src/lib/ocr/preprocess.ts pipeline the browser uses, then
// encodes the processed pixels to a temporary PNG for Tesseract.js to read.
//
// Usage:
//   node training/ocr_browser_bench.mjs <jobs.json> <lang> <raw|preprocessed> <runs> <out.json>
//
// Output JSON: { lang, mode, runs, results: [{ id, page, ms, text, lines, steps }] }

import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const Tesseract = require(path.join(ROOT, "web", "node_modules", "tesseract.js", "src", "index.js"));

function crc32Of(buffer) {
  if (typeof crc32 === "function") return crc32(buffer) >>> 0;
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32Of(Buffer.concat([tag, data])), 0);
  return Buffer.concat([length, tag, data, crc]);
}

function encodePng(image) {
  const { width, height, data } = image;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  const pixels = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw, { level: 6 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function main() {
  const [jobsPath, lang = "eng+fra+ara", mode = "raw", runsArg = "1", outPath] =
    process.argv.slice(2);
  if (!jobsPath || !outPath) {
    throw new Error("Usage: node ocr_browser_bench.mjs <jobs.json> <lang> <mode> <runs> <out.json>");
  }
  const jobs = JSON.parse(readFileSync(jobsPath, "utf8"));
  const runs = Math.max(1, Number(runsArg) || 1);
  const preprocessModule =
    mode === "preprocessed" ? await import("../web/src/lib/ocr/preprocess.ts") : null;

  const tempFiles = [];
  const prepared = jobs.map((job, index) => {
    const raw = readFileSync(job.raw);
    const source = {
      data: new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength),
      width: job.width,
      height: job.height,
    };
    let image = source;
    let steps = [];
    if (preprocessModule) {
      const result = preprocessModule.preprocessRgba(source);
      image = result.image;
      steps = result.steps;
    }
    const tempPath = path.join(
      os.tmpdir(),
      `kryptos-ocr-bench-${process.pid}-${index}.png`,
    );
    writeFileSync(tempPath, encodePng(image));
    tempFiles.push(tempPath);
    return { job, imagePath: tempPath, steps };
  });

  const cachePath = path.join(ROOT, ".hf-cache", "tesseract");
  mkdirSync(cachePath, { recursive: true });
  const worker = await Tesseract.createWorker(lang, 1, { cachePath });
  const results = [];
  try {
    // One unmeasured warm-up so the first measured page does not include model
    // init or JS/WASM warm-up.
    if (prepared.length > 0) {
      await worker.recognize(prepared[0].imagePath);
    }
    for (const entry of prepared) {
      const timings = [];
      let text = "";
      for (let run = 0; run < runs; run += 1) {
        const started = performance.now();
        const { data } = await worker.recognize(entry.imagePath);
        timings.push(performance.now() - started);
        text = data.text ?? "";
      }
      timings.sort((a, b) => a - b);
      const median = timings[Math.floor(timings.length / 2)];
      results.push({
        id: entry.job.id,
        page: entry.job.page ?? 0,
        ms: Math.round(median),
        text,
        lines: text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean),
        steps: entry.steps,
      });
    }
  } finally {
    await worker.terminate();
    for (const tempPath of tempFiles) {
      try {
        unlinkSync(tempPath);
      } catch {
        /* ignore cleanup failures */
      }
    }
  }

  writeFileSync(outPath, JSON.stringify({ lang, mode, runs, results }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
