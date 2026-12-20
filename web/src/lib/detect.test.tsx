import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { relayGroqDetect } from "@/lib/relay";
import { detectPii, resetOfflineCooldown, serviceKnownOffline } from "@/lib/detect";

vi.mock("@/lib/relay", () => ({
  relayGroqDetect: vi.fn(),
  relayModels: vi.fn(),
}));

function jsonResponse(data: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => data,
  } as unknown as Response;
}

beforeEach(() => {
  resetOfflineCooldown();
  vi.mocked(relayGroqDetect).mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("classifies a local timeout separately from offline and keeps rules usable", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    ),
  );
  const bundle = await detectPii("Email user@example.test", { timeoutMs: 25 });
  expect(bundle.local).toBeNull();
  expect(bundle.online).toBe(false);
  expect(bundle.localFailure).toBe("timeout");
  expect(serviceKnownOffline()).toBe(false);
});

it("classifies network failures as offline and does not retry during cooldown", async () => {
  const fetchMock = vi.fn(() => Promise.reject(new TypeError("Failed to fetch")));
  vi.stubGlobal("fetch", fetchMock);
  const first = await detectPii("Email user@example.test", { timeoutMs: 50 });
  expect(first.localFailure).toBe("offline");
  expect(serviceKnownOffline()).toBe(true);
  const second = await detectPii("Email user@example.test", { timeoutMs: 50 });
  expect(second.localFailure).toBe("offline");
  // Cooldown short-circuits without hitting the network again.
  expect(fetchMock).toHaveBeenCalledTimes(1);
  resetOfflineCooldown();
  expect(serviceKnownOffline()).toBe(false);
});

it("classifies service errors and reports opted-in Groq failures", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => jsonResponse({ error: "boom" }, false, 503)),
  );
  const error = await detectPii("Email user@example.test", { timeoutMs: 50 });
  expect(error.localFailure).toBe("error");

  resetOfflineCooldown();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      jsonResponse({ model: "local", device: "cpu", ms: 1, entities: [] }),
    ),
  );
  vi.mocked(relayGroqDetect).mockResolvedValue({
    ok: false,
    error: "quota exceeded",
  });
  const groq = await detectPii("Email user@example.test", {
    timeoutMs: 50,
    groq: { apiKey: "gsk_test_123456789", model: "llama-3.3-70b-versatile" },
  });
  expect(groq.groqConfigured).toBe(true);
  expect(groq.groq).toBeNull();
  expect(groq.groqFailure).toBe("quota exceeded");
  expect(groq.local).not.toBeNull();
  expect(groq.online).toBe(true);
});
