// Typed bridge to the Tauri shell (`desktop/src-tauri`).
//
// The desktop build sets `app.withGlobalTauri = true`, so the shell exposes
// `window.__TAURI__.core.invoke` and `window.__TAURI__.event.listen` without
// shipping @tauri-apps/api in the web bundle. Everything here is a no-op or
// throws a readable error outside the packaged app (plain browser preview).

export type ModelFileStatus = {
  path: string;
  size: number;
  ready: boolean;
  bytes: number;
};

export type ModelStatus = {
  ready: boolean;
  downloading: boolean;
  repoLayout: boolean;
  modelsDir: string;
  baseUrl: string;
  totalBytes: number;
  installedBytes: number;
  totalFiles: number;
  readyFiles: number;
  files: ModelFileStatus[];
};

export type DownloadProgress = {
  phase: "downloading" | "verifying" | "done" | "cancelled" | "error" | string;
  fileIndex: number;
  fileCount: number;
  filePath: string;
  fileDownloaded: number;
  fileSize: number;
  downloadedBytes: number;
  totalBytes: number;
  speedBytesPerSecond: number;
  etaSeconds: number | null;
  error: string | null;
};

export type EngineRole = "detect" | "relay" | "imaging";

export type EngineRuntime = {
  role: EngineRole | string;
  alive: boolean;
  running: boolean;
  pid: number | null;
  source: string;
};

export type EngineSpawnInfo = {
  role: EngineRole | string;
  pid: number | null;
  source: string;
  alive: boolean;
};

export type UpdateInfo = {
  current: string;
  latest: string;
  available: boolean;
  url: string;
  notes: string;
  publishedAt: string;
};

type TauriEvent<T> = { payload: T };

type TauriCore = {
  invoke?: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
};

type TauriEventApi = {
  listen?: <T>(event: string, handler: (event: TauriEvent<T>) => void) => Promise<() => void>;
};

type TauriGlobal = {
  core?: TauriCore;
  event?: TauriEventApi;
};

function tauriGlobal(): TauriGlobal | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { __TAURI__?: TauriGlobal }).__TAURI__;
}

/** True inside the Tauri webview (false in a normal browser preview). */
export function hasDesktopBridge(): boolean {
  const bridge = tauriGlobal();
  return typeof bridge?.core?.invoke === "function";
}

export async function invokeDesktop<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const core = tauriGlobal()?.core;
  if (!core || typeof core.invoke !== "function") {
    throw new Error("The Kryptos Local bridge is not available in this window.");
  }
  return core.invoke<T>(command, args);
}

/** Subscribe to a shell event; resolves to an unlisten function. */
export async function listenDesktop<T>(
  event: string,
  handler: (payload: T) => void,
): Promise<() => void> {
  const api = tauriGlobal()?.event;
  if (!api || typeof api.listen !== "function") return () => {};
  return api.listen<T>(event, (message) => handler(message.payload));
}
