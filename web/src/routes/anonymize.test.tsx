import type { ComponentType } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { DocumentBundle } from "@/lib/document-model";
import { extractText } from "@/lib/files";
import { getDocumentBundle } from "@/lib/document-store";
import { Route } from "@/routes/anonymize";
import { useVault } from "@/lib/store";

vi.mock("@/lib/relay", () => ({
  relayGroqDetect: vi.fn(async () => ({ ok: true, entities: [], model: "" })),
  relayModels: vi.fn(async () => ({ ok: true, models: [] })),
}));

vi.mock("@/lib/document-store", async () => {
  const actual = await vi.importActual<typeof import("@/lib/document-store")>(
    "@/lib/document-store",
  );
  return { ...actual, getDocumentBundle: vi.fn(), saveDocument: vi.fn() };
});

vi.mock("@/lib/page-preview", () => ({
  renderPagePreviews: vi.fn(async (_file: Blob, page: { index: number }) => ({
    original: { url: `original-${page.index}`, width: 600, height: 800 },
    anonymized: { url: `anonymized-${page.index}`, width: 600, height: 800 },
    base: {},
    width: 600,
    height: 800,
  })),
}));

vi.mock("@/lib/files", async () => {
  const actual = await vi.importActual<typeof import("@/lib/files")>("@/lib/files");
  return { ...actual, extractText: vi.fn() };
});

const Anonymize = Route.options.component as unknown as ComponentType;

const MODEL_SOURCE =
  "Email user@example.test and card 4242 4242 4242 4242 about the blue folder.";

const TWO_OCCURRENCES =
  "Email amina@example.test and amina@example.test again. Phone 415 555 0148.";

type DetectDeferred = {
  resolve: (data: unknown) => void;
  reject: (error: unknown) => void;
};
type ExtractDeferred = { resolve: (text: string) => void; reject: (error: unknown) => void };

let detectDeferred: DetectDeferred[] = [];
let extractDeferred: ExtractDeferred[] = [];
let writeText: ReturnType<typeof vi.fn>;

function jsonResponse(data: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => data } as unknown as Response;
}

function resetStore() {
  useVault.setState({
    ledger: [],
    strict: true,
    threshold: 0.5,
    anonymizeGroqEnabled: false,
    anonymizeGroqKey: "",
    anonymizeGroqModel: "llama-3.3-70b-versatile",
    keepDocumentOriginals: false,
  });
}

function serviceEntity(text: string, value: string, kind = "PERSON", source = "model") {
  const start = text.indexOf(value);
  return {
    label: kind,
    kind,
    start,
    end: start + value.length,
    text: value,
    score: 0.96,
    source,
  };
}

beforeEach(() => {
  detectDeferred = [];
  extractDeferred = [];
  writeText = vi.fn(async () => undefined);
  resetStore();
  window.history.replaceState({}, "", "/");
  vi.mocked(getDocumentBundle).mockReset();
  vi.mocked(extractText).mockReset();
  vi.mocked(extractText).mockImplementation(
    () =>
      new Promise<string>((resolve, reject) => {
        extractDeferred.push({ resolve, reject });
      }) as ReturnType<typeof extractText>,
  );

  vi.stubGlobal(
    "requestAnimationFrame",
    (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/health")) {
        return Promise.resolve(jsonResponse({ model: "local-model", device: "cpu" }));
      }
      if (url.endsWith("/detect")) {
        return new Promise<Response>((resolve, reject) => {
          detectDeferred.push({
            resolve: (data) => resolve(jsonResponse(data)),
            reject,
          });
        });
      }
      return Promise.reject(new Error(`Unexpected fetch ${url}`));
    }),
  );
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: vi.fn(() => "blob:preview"),
  });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function startAnalysis(text = MODEL_SOURCE) {
  render(<Anonymize />);
  fireEvent.change(screen.getByLabelText("Source text"), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: /^Anonymize$/ }));
  await waitFor(() => expect(detectDeferred.length).toBeGreaterThan(0));
}

it("shows instant rule results before the model resolves, then adds model spans", async () => {
  render(<Anonymize />);
  fireEvent.change(screen.getByLabelText("Source text"), { target: { value: MODEL_SOURCE } });
  fireEvent.click(screen.getByRole("button", { name: /^Anonymize$/ }));

  // Rules are synchronous: a reviewed copy is available before /detect answers.
  await waitFor(() => expect(document.body.textContent).toContain("[[EMAIL_1]]"));
  expect(screen.getByText("Rules")).toBeTruthy();
  expect(document.body.textContent).toContain("Scanning local model");
  expect(document.body.textContent).toContain("[[CARD_1]]");
  expect(screen.queryByLabelText("Include blue folder")).toBeNull();

  await waitFor(() => expect(detectDeferred.length).toBe(1));
  await act(async () => {
    detectDeferred[0].resolve({
      model: "local-model",
      device: "cpu",
      ms: 12,
      entities: [serviceEntity(MODEL_SOURCE, "blue folder")],
    });
  });
  await waitFor(() => expect(document.body.textContent).toContain("Model complete"));
  expect(screen.getByLabelText("Include blue folder")).toBeTruthy();
  expect(document.body.textContent).toContain("[[PERSON_1]]");
});

it("ignores stale model responses after the source changed", async () => {
  const next = "Email omar@example.test about the blue folder.";
  await startAnalysis();
  fireEvent.change(screen.getByLabelText("Source text"), { target: { value: next } });
  fireEvent.click(screen.getByRole("button", { name: /^Anonymize$/ }));
  await waitFor(() => expect(detectDeferred.length).toBe(2));

  await act(async () => {
    detectDeferred[0].resolve({
      model: "local-model",
      device: "cpu",
      ms: 20,
      entities: [serviceEntity(next, "blue folder")],
    });
  });
  expect(screen.queryByLabelText("Include blue folder")).toBeNull();
  expect(document.body.textContent).not.toContain("Model complete");

  await act(async () => {
    detectDeferred[1].resolve({
      model: "local-model",
      device: "cpu",
      ms: 9,
      entities: [serviceEntity(next, "blue folder")],
    });
  });
  await waitFor(() => expect(screen.getByLabelText("Include blue folder")).toBeTruthy());
  expect(document.body.textContent).toContain("Model complete");
});

it("toggles per value and per occurrence, filters/bulk-applies, and exports reviewed copy", async () => {
  await startAnalysis(TWO_OCCURRENCES);
  await act(async () => {
    detectDeferred[0].resolve({ model: "local-model", device: "cpu", ms: 5, entities: [] });
  });
  await waitFor(() => expect(document.body.textContent).toContain("Model complete"));

  const output = () => screen.getByLabelText("Reviewed anonymized output");
  expect(within(output()).getAllByText("[[EMAIL_1]]")).toHaveLength(2);
  expect(within(output()).queryAllByText("amina@example.test")).toHaveLength(0);

  // Clicking an original value selects its reviewed token occurrence.
  fireEvent.click(
    screen.getByRole("button", { name: "Inspect amina@example.test occurrence 1" }),
  );
  expect(
    screen
      .getByRole("button", { name: "Inspect [[EMAIL_1]] occurrence 1" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  expect(
    screen
      .getByRole("button", { name: "Inspect [[EMAIL_1]] occurrence 2" })
      .getAttribute("aria-pressed"),
  ).toBe("false");

  // Exclude only the first occurrence: one token and one original remain.
  fireEvent.click(
    screen.getByRole("button", { name: "Exclude occurrence 1 of amina@example.test" }),
  );
  await waitFor(() =>
    expect(within(output()).getAllByText("[[EMAIL_1]]")).toHaveLength(1),
  );
  expect(within(output()).getByText("amina@example.test")).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Include occurrence 1 of amina@example.test" }),
  ).toBeTruthy();

  // Reset, then toggle the value off entirely.
  fireEvent.click(screen.getByRole("button", { name: "Reset" }));
  const emailCheckbox = screen.getByLabelText(
    "Include amina@example.test",
  ) as HTMLInputElement;
  expect(emailCheckbox.checked).toBe(true);
  fireEvent.click(emailCheckbox);
  await waitFor(() =>
    expect((screen.getByLabelText("Include amina@example.test") as HTMLInputElement).checked).toBe(
      false,
    ),
  );
  expect(within(output()).queryByText("[[EMAIL_1]]")).toBeNull();
  expect(within(output()).getAllByText("amina@example.test")).toHaveLength(2);

  // Bulk actions only touch the filtered kind.
  fireEvent.click(screen.getByRole("button", { name: "Reset" }));
  fireEvent.click(screen.getByRole("button", { name: /^Email\b/ }));
  fireEvent.click(screen.getByRole("button", { name: "Disable shown" }));
  await waitFor(() => expect(within(output()).queryByText("[[EMAIL_1]]")).toBeNull());
  expect(within(output()).getByText("[[PHONE_1]]")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: /^All kinds/ }));
  fireEvent.change(screen.getByLabelText("Filter detections"), {
    target: { value: "Phone" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Disable shown" }));
  await waitFor(() => expect(within(output()).queryByText("[[PHONE_1]]")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "Enable shown" }));
  await waitFor(() => expect(within(output()).getByText("[[PHONE_1]]")).toBeTruthy());
  // The email stayed excluded: the bulk action was scoped to the filter.
  expect(within(output()).queryByText("[[EMAIL_1]]")).toBeNull();

  // Show originals blocks export/copy/ledger; hiding restores it.
  fireEvent.click(screen.getByRole("button", { name: "Reset" }));
  fireEvent.change(screen.getByLabelText("Filter detections"), { target: { value: "" } });
  fireEvent.click(screen.getByRole("switch", { name: /Show originals/i }));
  await waitFor(() =>
    expect((screen.getByRole("button", { name: /^Download$/ }) as HTMLButtonElement).disabled).toBe(
      true,
    ),
  );
  expect((screen.getByRole("button", { name: /^Copy$/ }) as HTMLButtonElement).disabled).toBe(true);
  expect(
    (screen.getByRole("button", { name: /^Count this pass$/ }) as HTMLButtonElement).disabled,
  ).toBe(true);
  expect(screen.getByRole("switch", { name: /Showing originals/i })).toBeTruthy();
  fireEvent.click(screen.getByRole("switch", { name: /Showing originals/i }));
  await waitFor(() =>
    expect((screen.getByRole("button", { name: /^Download$/ }) as HTMLButtonElement).disabled).toBe(
      false,
    ),
  );
  expect((screen.getByRole("button", { name: /^Copy$/ }) as HTMLButtonElement).disabled).toBe(false);
  expect(
    (screen.getByRole("button", { name: /^Count this pass$/ }) as HTMLButtonElement).disabled,
  ).toBe(false);

  // Copy uses only the reviewed selection.
  fireEvent.click(screen.getByRole("button", { name: /^Copy$/ }));
  await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
  const copied = String(writeText.mock.calls[0][0]);
  expect(copied).toContain("[[EMAIL_1]]");
  expect(copied).toContain("[[PHONE_1]]");
  expect(copied).not.toContain("amina@example.test");

  // A new analysis resets manual overrides back to auto-detected defaults.
  fireEvent.click(screen.getByLabelText("Include amina@example.test"));
  await waitFor(() => expect(within(output()).queryByText("[[EMAIL_1]]")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: /Re-anonymize/ }));
  await waitFor(() => expect(detectDeferred.length).toBe(2));
  expect((screen.getByLabelText("Include amina@example.test") as HTMLInputElement).checked).toBe(
    true,
  );
  expect(within(output()).getAllByText("[[EMAIL_1]]")).toHaveLength(2);
});

it("recovers from an offline model failure with rules-only output and retry", async () => {
  await startAnalysis();
  await act(async () => {
    detectDeferred[0].reject(new TypeError("Failed to fetch"));
  });
  await waitFor(() =>
    expect(document.body.textContent).toMatch(/Local model offline — showing rules-only result/),
  );
  expect(document.body.textContent).toContain("[[EMAIL_1]]");
  expect(screen.getByRole("button", { name: "Disable shown" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: /Re-anonymize/ }));
  await waitFor(() => expect(detectDeferred.length).toBe(2));
  await act(async () => {
    detectDeferred[1].resolve({
      model: "local-model",
      device: "cpu",
      ms: 7,
      entities: [serviceEntity(MODEL_SOURCE, "blue folder")],
    });
  });
  await waitFor(() => expect(document.body.textContent).toContain("Model complete"));
  expect(screen.queryByText(/Local model offline/)).toBeNull();
  expect(screen.getByLabelText("Include blue folder")).toBeTruthy();
});

it.each([
  [
    "timeout",
    Object.assign(new Error("aborted"), { name: "AbortError" }),
    /Local model timed out — showing rules-only result/,
  ],
  [
    "error",
    new Error("service 503"),
    /Local model scan failed — showing rules-only result/,
  ],
] as const)("recovers from a model %s with rules-only output and retry", async (_label, failure, pattern) => {
  await startAnalysis();
  await act(async () => {
    detectDeferred[0].reject(failure);
  });
  await waitFor(() => expect(document.body.textContent).toMatch(pattern));
  expect(document.body.textContent).toContain("[[EMAIL_1]]");
  expect(screen.getByRole("button", { name: "Disable shown" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: /Re-anonymize/ }));
  await waitFor(() => expect(detectDeferred.length).toBe(2));
  await act(async () => {
    detectDeferred[1].resolve({
      model: "local-model",
      device: "cpu",
      ms: 7,
      entities: [serviceEntity(MODEL_SOURCE, "blue folder")],
    });
  });
  await waitFor(() => expect(document.body.textContent).toContain("Model complete"));
  expect(screen.getByLabelText("Include blue folder")).toBeTruthy();
  expect(document.body.textContent).not.toMatch(pattern);
});

it("hides and shows every detection regardless of the active filter", async () => {
  await startAnalysis();
  await act(async () => {
    detectDeferred[0].resolve({ model: "local-model", device: "cpu", ms: 5, entities: [] });
  });
  await waitFor(() => expect(document.body.textContent).toContain("Model complete"));
  const output = () => screen.getByLabelText("Reviewed anonymized output");
  expect(within(output()).getByText("[[EMAIL_1]]")).toBeTruthy();
  expect(within(output()).getByText("[[CARD_1]]")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: /^Email\b/ }));
  expect(screen.queryByLabelText("Include 4242 4242 4242 4242")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Hide all" }));
  await waitFor(() => expect(within(output()).queryByText("[[EMAIL_1]]")).toBeNull());
  expect(within(output()).queryByText("[[CARD_1]]")).toBeNull();
  expect(
    (screen.getByLabelText("Include user@example.test") as HTMLInputElement).checked,
  ).toBe(false);

  fireEvent.click(screen.getByRole("button", { name: "Show all" }));
  await waitFor(() => expect(within(output()).getByText("[[EMAIL_1]]")).toBeTruthy());
  expect(within(output()).getByText("[[CARD_1]]")).toBeTruthy();
  expect(
    (screen.getByLabelText("Include user@example.test") as HTMLInputElement).checked,
  ).toBe(true);
});

it("filters detections by kind and source", async () => {
  await startAnalysis();
  await act(async () => {
    detectDeferred[0].resolve({
      model: "local-model",
      device: "cpu",
      ms: 7,
      entities: [serviceEntity(MODEL_SOURCE, "blue folder")],
    });
  });
  await waitFor(() => expect(screen.getByLabelText("Include blue folder")).toBeTruthy());

  fireEvent.click(screen.getByRole("button", { name: /^Email\b/ }));
  expect(screen.getByLabelText("Include user@example.test")).toBeTruthy();
  expect(screen.queryByLabelText("Include blue folder")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: /^Local model\b/ }));
  expect(screen.queryByLabelText("Include user@example.test")).toBeNull();
  // No entity is both Email and model-sourced.
  expect(screen.getByText(/No detection matches these filters/)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: /^All kinds/ }));
  await waitFor(() => expect(screen.getByLabelText("Include blue folder")).toBeTruthy());
  expect(screen.queryByLabelText("Include user@example.test")).toBeNull();
});

it("never overwrites text edited while OCR extraction is still running", async () => {
  render(<Anonymize />);
  const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
  const file = new File(["hello"], "note.txt", { type: "text/plain" });
  await act(async () => {
    fireEvent.change(fileInput, { target: { files: [file] } });
  });
  await waitFor(() => expect(extractDeferred.length).toBe(1));
  fireEvent.change(screen.getByLabelText("Source text"), {
    target: { value: "Typed replacement" },
  });
  await act(async () => {
    extractDeferred[0].resolve("OCR late text");
  });
  expect((screen.getByLabelText("Source text") as HTMLTextAreaElement).value).toBe(
    "Typed replacement",
  );
});

it("loads OCR text when the source was not edited meanwhile", async () => {
  render(<Anonymize />);
  const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
  const file = new File(["hello"], "note.txt", { type: "text/plain" });
  await act(async () => {
    fireEvent.change(fileInput, { target: { files: [file] } });
  });
  await waitFor(() => expect(extractDeferred.length).toBe(1));
  await act(async () => {
    extractDeferred[0].resolve("OCR late text");
  });
  await waitFor(() =>
    expect((screen.getByLabelText("Source text") as HTMLTextAreaElement).value).toContain(
      "OCR late text",
    ),
  );
});

it("reopens a saved history document with its persisted page selection", async () => {
  window.history.replaceState({}, "", "/anonymize?document=doc-1");
  const text = "Email amina@example.test.";
  const bundle: DocumentBundle = {
    record: {
      id: "doc-1",
      name: "saved.pdf",
      mime: "application/pdf",
      size: 2048,
      sourceKind: "pdf",
      pageCount: 1,
      createdAt: 1,
      updatedAt: 1,
      status: "ready",
      keepOriginal: true,
      originalRetained: true,
      hasOutput: true,
      entityCount: 1,
    },
    pages: [
      {
        index: 0,
        width: 600,
        height: 800,
        kind: "digital",
        text: [
          {
            text,
            rect: { x: 0, y: 0, width: 1, height: 0.05 },
            source: "embedded",
          },
        ],
        images: [],
      },
    ],
    entities: [
      {
        id: "[[EMAIL_1]]",
        token: "[[EMAIL_1]]",
        kind: "EMAIL",
        value: "amina@example.test",
        occurrences: [
          {
            id: "occ-1",
            page: 0,
            rects: [{ x: 0.1, y: 0.1, width: 0.3, height: 0.05 }],
            enabled: true,
            source: "regex",
            score: 0.9,
          },
        ],
      },
    ],
    original: new Blob(["pdf"], { type: "application/pdf" }),
  };
  vi.mocked(getDocumentBundle).mockResolvedValue(bundle);

  render(<Anonymize />);
  await waitFor(() =>
    expect((screen.getByLabelText("Source text") as HTMLTextAreaElement).value).toBe(text),
  );
  expect(
    (screen.getByLabelText("Include amina@example.test") as HTMLInputElement).checked,
  ).toBe(true);
  expect(screen.getByLabelText("Reviewed anonymized output").textContent).toContain(
    "[[EMAIL_1]]",
  );
  await waitFor(() =>
    expect(screen.getByAltText("Original page 1").getAttribute("src")).toBe("original-0"),
  );
  expect(
    screen.getByRole("button", {
      name: "Select amina@example.test occurrence 1 on page 1",
    }),
  ).toBeTruthy();
  expect(
    screen.getByRole("button", {
      name: "Select [[EMAIL_1]] occurrence 1 on page 1",
    }),
  ).toBeTruthy();
});
