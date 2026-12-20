// Persistent offline cache for browser OCR model files (used by the OCR
// engine for multi-megabyte model downloads; only assets, never documents).
//
// HTTP `force-cache` is only a hint and does not guarantee the browser keeps
// multi-megabyte ONNX files between sessions. The Cache Storage API gives an
// explicit local copy: after the first download, OCR initializes with no
// network at all. Only model files are cached — never document content.

export const MODEL_CACHE_NAME = "nemo-ocr-models-v1";

export type CacheLike = {
  match(request: string): Promise<Response | undefined>;
  put(request: string, response: Response): Promise<void>;
};

export type CacheStorageLike = {
  open(name: string): Promise<CacheLike>;
};

export type ModelCacheDeps = {
  cacheStorage?: CacheStorageLike | null;
  fetchImpl?: typeof fetch;
  cacheName?: string;
};

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

function defaultCacheStorage(): CacheStorageLike | null {
  try {
    return (globalThis as { caches?: CacheStorageLike }).caches ?? null;
  } catch {
    return null;
  }
}

async function openCache(deps: ModelCacheDeps): Promise<CacheLike | null> {
  const storage = deps.cacheStorage === undefined ? defaultCacheStorage() : deps.cacheStorage;
  if (!storage) return null;
  try {
    return await storage.open(deps.cacheName ?? MODEL_CACHE_NAME);
  } catch {
    // Private mode, quota disabled, or an opaque origin: online fetch still works.
    return null;
  }
}

async function loadResponse(
  url: string,
  label: string,
  deps: ModelCacheDeps,
): Promise<Response> {
  const cache = await openCache(deps);
  if (cache) {
    try {
      const hit = await cache.match(url);
      if (hit && hit.ok) return hit;
    } catch {
      // A broken cache entry is treated as a miss.
    }
  }

  const fetcher = deps.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetcher(url, { cache: "force-cache" });
  } catch (error) {
    throw new Error(
      `OCR couldn't download ${label}. Check the network connection and try again. (${errorMessage(error)})`,
    );
  }
  if (!response.ok) {
    throw new Error(`OCR couldn't download ${label} (HTTP ${response.status}).`);
  }
  if (cache) {
    try {
      // Clone before the body is consumed, then persist for offline use.
      await cache.put(url, response.clone());
    } catch {
      // Quota exceeded / storage disabled: continue with the fetched bytes.
    }
  }
  return response;
}

/** Download (or load from the local offline cache) a model as bytes. */
export async function fetchCachedBytes(
  url: string,
  label: string,
  deps: ModelCacheDeps = {},
): Promise<Uint8Array> {
  const response = await loadResponse(url, label, deps);
  return new Uint8Array(await response.arrayBuffer());
}

/** Download (or load from the local offline cache) a text config/dictionary. */
export async function fetchCachedText(
  url: string,
  label: string,
  deps: ModelCacheDeps = {},
): Promise<string> {
  const response = await loadResponse(url, label, deps);
  return response.text();
}
