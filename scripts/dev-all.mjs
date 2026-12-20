#!/usr/bin/env node
// Start the Python API and the Vite web app together with one command.
//
//   From web/:  npm run dev:all
//   From root:  node scripts/dev-all.mjs
//
// Environment:
//   ANONYMIZER_API_PORT  API port (default 8000, next free port if busy)
//   ANONYMIZER_WEB_PORT  web port (default 3000, next free port if busy)
//   VITE_ANONYMIZER_API_URL  overrides the URL passed to the web app
//
// Ctrl+C stops both processes. If either process exits, the other is stopped
// so no orphan server keeps running in the background. A busy default port is
// skipped instead of failing with WinError 10048, so a leftover server or
// another project on 8000/3000 never prevents the app from starting.

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const webDir = path.join(root, "web");
const requestedApiPort = process.env.ANONYMIZER_API_PORT || "8000";
const requestedWebPort = Number(process.env.ANONYMIZER_WEB_PORT || 3000);

function canBind(port, host) {
  return new Promise((resolve) => {
    const socket = net.createServer();
    socket.once("error", () => resolve(false));
    socket.once("listening", () => socket.close(() => resolve(true)));
    try {
      socket.listen(port, host);
    } catch {
      resolve(false);
    }
  });
}

async function portIsFree(port) {
  if (!(await canBind(port, "127.0.0.1"))) return false;
  // Vite listens on localhost, which may resolve to ::1 only on Windows.
  return canBind(port, "::1");
}

async function pickPort(preferred, label) {
  if (await portIsFree(preferred)) return preferred;
  for (let candidate = preferred + 1; candidate < preferred + 40; candidate += 1) {
    if (await portIsFree(candidate)) {
      console.warn(
        `[setup] ${label} port ${preferred} is already in use; using port ${candidate} instead.`,
      );
      return candidate;
    }
  }
  throw new Error(`no free port found for ${label} near ${preferred}`);
}

const apiPort = await pickPort(Number(requestedApiPort), "API");
const apiHost = "127.0.0.1";
// Browsers resolve localhost to ::1 on some systems while uvicorn listens on
// 127.0.0.1 only, so point the web app at the exact reachable address.
const apiUrl = process.env.VITE_ANONYMIZER_API_URL || `http://${apiHost}:${apiPort}`;

const children = [];
let shuttingDown = false;

function prefixStream(stream, target, prefix) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) target.write(`${prefix}${line}\n`);
  });
  stream.on("end", () => {
    if (buffer) target.write(`${prefix}${buffer}\n`);
  });
}

function killTree(child) {
  if (!child || child.killed || !child.pid) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill("SIGTERM");
  }
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) killTree(child);
  setTimeout(() => process.exit(code), 600);
}

function run(name, command, cwd, env) {
  const child = spawn(command, {
    cwd,
    env: { ...process.env, ...env },
    shell: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  const tag = `[${name}] `;
  prefixStream(child.stdout, process.stdout, tag);
  prefixStream(child.stderr, process.stderr, tag);
  child.on("error", (err) => {
    console.error(`${tag}failed to start: ${err.message}`);
    shutdown(1);
  });
  child.on("exit", (code, signal) => {
    if (shuttingDown) return;
    console.error(
      `${tag}exited (code=${code ?? "null"} signal=${signal ?? "null"}) — stopping the other process.`,
    );
    shutdown(code || 1);
  });
  return child;
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
process.on("SIGHUP", () => shutdown(0));

const yunetModel = path.join(root, "models", "face_detection_yunet_2023mar.onnx");
if (!process.env.ANONYMIZER_YUNET_MODEL && !existsSync(yunetModel)) {
  console.log("[setup] YuNet face model not found; downloading it once (~230 KB)...");
  const result = spawnSync("uv run python scripts/download_yunet.py", {
    cwd: root,
    stdio: "inherit",
    shell: true,
  });
  if (result.status !== 0 || !existsSync(yunetModel)) {
    console.warn(
      "[hint] Could not download YuNet: faces will not be blurred until you run " +
        "`uv run python scripts/download_yunet.py` (or set ANONYMIZER_YUNET_MODEL).\n",
    );
  }
}

const ocrModel = path.join(root, "models", "latin_PP-OCRv5_rec_mobile.onnx");
if (!process.env.ANONYMIZER_RAPIDOCR_LATIN_MODEL && !existsSync(ocrModel)) {
  console.log("[setup] PP-OCRv5 Latin OCR model not found; downloading it once (~8 MB)...");
  const result = spawnSync("uv run python scripts/download_ocr_models.py", {
    cwd: root,
    stdio: "inherit",
    shell: true,
  });
  if (result.status !== 0 || !existsSync(ocrModel)) {
    console.warn(
      "[hint] Could not download the OCR model: OCR falls back to EasyOCR until you run " +
        "`uv run python scripts/download_ocr_models.py` (or set ANONYMIZER_RAPIDOCR_LATIN_MODEL).\n",
    );
  }
}

const webPort = await pickPort(requestedWebPort, "web");
const webCommand =
  webPort === requestedWebPort ? "npm run dev" : `npm run dev -- --port ${webPort}`;

console.log(`Starting API on http://${apiHost}:${apiPort} and web on http://localhost:${webPort}`);
console.log("Press Ctrl+C to stop both.\n");

run(
  "api",
  `uv run --extra api uvicorn anonymizer.api.app:app --host ${apiHost} --port ${apiPort}`,
  root,
  {},
);
// VITE_ANONYMIZER_API_URL must be set when Vite starts; pass the exact
// reachable API URL so the web app always talks to this API instance.
run(
  "web",
  webCommand,
  webDir,
  { VITE_ANONYMIZER_API_URL: process.env.VITE_ANONYMIZER_API_URL || apiUrl },
);
