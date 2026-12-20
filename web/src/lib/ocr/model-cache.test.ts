import assert from "node:assert/strict";
import test from "node:test";
import {
  fetchCachedBytes,
  fetchCachedText,
  type CacheLike,
  type CacheStorageLike,
} from "./model-cache.ts";

function memoryCacheStorage(options: { failPut?: boolean; failMatch?: boolean } = {}) {
  const entries = new Map<string, { body: ArrayBuffer; status: number; headers: [string, string][] }>();
  const cache: CacheLike = {
    async match(request) {
      if (options.failMatch) throw new Error("cache read failed");
      const hit = entries.get(request);
      if (!hit) return undefined;
      return new Response(hit.body.slice(0), { status: hit.status, headers: hit.headers });
    },
    async put(request, response) {
      if (options.failPut) throw new Error("quota exceeded");
      const body = await response.arrayBuffer();
      entries.set(request, {
        body,
        status: response.status,
        headers: Array.from(response.headers.entries()),
      });
    },
  };
  const storage: CacheStorageLike & { entries: typeof entries } = {
    entries,
    async open() {
      return cache;
    },
  };
  return storage;
}

test("caches model bytes and uses them offline on the next run", async () => {
  const storage = memoryCacheStorage();
  let calls = 0;
  const fetchImpl = (async (url: string) => {
    calls += 1;
    assert.equal(url, "https://models.test/ocr.onnx");
    return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
  }) as unknown as typeof fetch;

  const first = await fetchCachedBytes("https://models.test/ocr.onnx", "OCR model", {
    cacheStorage: storage,
    fetchImpl,
  });
  assert.deepEqual(Array.from(first), [1, 2, 3, 4]);
  assert.equal(calls, 1);
  assert.equal(storage.entries.size, 1);

  // Offline: the network now fails, but the cached copy still resolves.
  const offline = (async () => {
    throw new TypeError("offline");
  }) as unknown as typeof fetch;
  const second = await fetchCachedBytes("https://models.test/ocr.onnx", "OCR model", {
    cacheStorage: storage,
    fetchImpl: offline,
  });
  assert.deepEqual(Array.from(second), [1, 2, 3, 4]);
  assert.equal(calls, 1);
});

test("caches the recognition dictionary text as well", async () => {
  const storage = memoryCacheStorage();
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response("- a\n- b\n", { status: 200 });
  }) as unknown as typeof fetch;
  const url = "https://models.test/inference.yml";
  assert.equal(
    await fetchCachedText(url, "recognition dictionary", { cacheStorage: storage, fetchImpl }),
    "- a\n- b\n",
  );
  assert.equal(
    await fetchCachedText(url, "recognition dictionary", { cacheStorage: storage, fetchImpl }),
    "- a\n- b\n",
  );
  assert.equal(calls, 1);
});

test("reports clear errors for HTTP failures and offline cache misses", async () => {
  const storage = memoryCacheStorage();
  const notFound = (async () => new Response("missing", { status: 404 })) as unknown as typeof fetch;
  await assert.rejects(
    fetchCachedBytes("https://models.test/missing.onnx", "layout model", {
      cacheStorage: storage,
      fetchImpl: notFound,
    }),
    /layout model.*HTTP 404/,
  );
  assert.equal(storage.entries.size, 0);

  const offline = (async () => {
    throw new TypeError("network down");
  }) as unknown as typeof fetch;
  await assert.rejects(
    fetchCachedBytes("https://models.test/layout.onnx", "layout model", {
      cacheStorage: storage,
      fetchImpl: offline,
    }),
    /layout model.*network down/,
  );
});

test("a broken or full cache never blocks online OCR", async () => {
  const failingPut = memoryCacheStorage({ failPut: true });
  const fetchImpl = (async () => new Response("abc", { status: 200 })) as unknown as typeof fetch;
  const bytes = await fetchCachedBytes("https://models.test/rec.onnx", "recognition model", {
    cacheStorage: failingPut,
    fetchImpl,
  });
  assert.equal(new TextDecoder().decode(bytes), "abc");

  const failingMatch = memoryCacheStorage({ failMatch: true });
  const text = await fetchCachedText("https://models.test/rec.yml", "recognition dictionary", {
    cacheStorage: failingMatch,
    fetchImpl: (async () => new Response("dict", { status: 200 })) as unknown as typeof fetch,
  });
  assert.equal(text, "dict");

  const noStorage = await fetchCachedText("https://models.test/rec.yml", "recognition dictionary", {
    cacheStorage: null,
    fetchImpl: (async () => new Response("dict", { status: 200 })) as unknown as typeof fetch,
  });
  assert.equal(noStorage, "dict");
});
