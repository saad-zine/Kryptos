import assert from "node:assert/strict";
import test from "node:test";
import { doclingImage, isAbortError } from "../docling.ts";

type Listener<T> = (event: T) => void;

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: Listener<{ data: unknown }> | null = null;
  onerror: Listener<{ message?: string }> | null = null;
  onmessageerror: Listener<unknown> | null = null;
  posted: Array<{ id: number; type: string }> = [];
  terminated = false;

  url: URL;
  options?: unknown;

  constructor(url: URL, options?: unknown) {
    this.url = url;
    this.options = options;
    FakeWorker.instances.push(this);
  }

  postMessage(message: { id: number; type: string }) {
    this.posted.push(message);
  }

  terminate() {
    this.terminated = true;
  }

  emit(message: unknown) {
    this.onmessage?.({ data: message });
  }
}

async function flush(times = 4) {
  for (let index = 0; index < times; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function withFakeWorker(run: () => Promise<void>) {
  const original = (globalThis as { Worker?: unknown }).Worker;
  FakeWorker.instances = [];
  (globalThis as { Worker?: unknown }).Worker = FakeWorker;
  try {
    await run();
  } finally {
    for (const worker of FakeWorker.instances) worker.terminate();
    if (original === undefined) {
      delete (globalThis as { Worker?: unknown }).Worker;
    } else {
      (globalThis as { Worker?: unknown }).Worker = original;
    }
  }
}

test("OCR worker progress, early cancel, posted abort and recovery", async () => {
  await withFakeWorker(async () => {
    // Already-aborted signals fail before a worker is even created.
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      doclingImage(new Uint8Array([1]).buffer, "cancelled.png", undefined, aborted.signal),
      (error: unknown) => isAbortError(error),
    );
    assert.equal(FakeWorker.instances.length, 0);

    // Aborting a posted task terminates the wasm worker.
    const controller = new AbortController();
    const pending = doclingImage(
      new Uint8Array([1, 2, 3]).buffer,
      "scan.png",
      undefined,
      controller.signal,
    );
    await flush();
    const first = FakeWorker.instances[0];
    assert.ok(first);
    first.emit({ type: "ready" });
    await flush();
    assert.equal(first.posted.length, 1);
    assert.equal(first.posted[0].type, "image");

    controller.abort();
    await assert.rejects(pending, (error: unknown) => isAbortError(error));
    assert.equal(first.terminated, true);

    // The next request starts a fresh worker; cancelling before it is ready
    // rejects the task but leaves the worker reusable.
    const earlyController = new AbortController();
    const early = doclingImage(
      new Uint8Array([4]).buffer,
      "early.png",
      undefined,
      earlyController.signal,
    );
    await flush();
    assert.equal(FakeWorker.instances.length, 2);
    const second = FakeWorker.instances[1];
    assert.equal(second.posted.length, 0);
    earlyController.abort();
    await assert.rejects(early, (error: unknown) => isAbortError(error));
    assert.equal(second.terminated, false);

    second.emit({ type: "ready" });
    await flush();
    assert.equal(second.posted.length, 0);

    // Progress phases from status messages, and Markdown cleanup on done.
    const phases: string[] = [];
    const next = doclingImage(new Uint8Array([5]).buffer, "pages.pdf", (phase) =>
      phases.push(phase),
    );
    await flush();
    assert.equal(FakeWorker.instances.length, 2);
    assert.equal(second.posted.length, 1);
    const id = second.posted[0].id;
    assert.notEqual(id, first.posted[0].id);
    second.emit({ type: "status", id, phase: "loading" });
    second.emit({ type: "status", id, phase: "recognizing" });
    second.emit({ type: "done", id, text: "# Bonjour\n\n**Célia**" });
    assert.equal(await next, "Bonjour\n\nCélia");
    assert.deepEqual(phases, ["loading", "recognizing"]);
  });
});
