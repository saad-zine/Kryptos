// Synthetic sentinel leak regression suite (issue #95).
//
// Every value in tests/fixtures/sentinel/manifest.json is fake. This suite
// makes sure a sentinel cannot survive into masked output, provider requests,
// exported PDFs, saved history or the OCR model cache.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { anonymize, applySelection, restore, validateLuhn, type Hit } from "./anonymize.ts";
import { buildWire } from "./chat-wire.ts";
import type {
  DocumentEntity,
  DocumentPage,
  ImageRegion,
  TextSpan,
} from "./document-model.ts";
import { assembleRedactedPdf, drawRedactedPage } from "./document-render.ts";
import {
  sanitizeHistoryEntities,
  sanitizeHistoryPages,
  shouldStoreBlob,
} from "./history-sanitize.ts";
import { dedupeLedger, MAX_LEDGER_ENTRIES, mergeLedger } from "./ledger.ts";
import { scanReply } from "./leak.ts";
import { fetchCachedBytes, MODEL_CACHE_NAME } from "./ocr/model-cache.ts";
import { buildPageTextMap, rectsForRange, textFromSpans } from "./page-text.ts";

const FIXTURES = new URL("../../../tests/fixtures/sentinel/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("manifest.json", FIXTURES), "utf8")) as {
  sentinels: Record<string, string>;
};
const NOTE = readFileSync(new URL("sentinel_note.txt", FIXTURES), "utf8");

function assertNoSentinels(value: string, surface: string) {
  for (const [key, sentinel] of Object.entries(manifest.sentinels)) {
    assert.ok(
      !value.includes(sentinel),
      `${surface} leaked sentinel "${key}" (${sentinel})`,
    );
  }
}

test("pasted-text anonymize, per-token toggles and restore stay local", () => {
  const first = anonymize(NOTE);
  assertNoSentinels(first.text, "masked text");
  const emailHit = first.hits.find((hit) => hit.value === manifest.sentinels.email);
  const cardHit = first.hits.find((hit) => hit.value === manifest.sentinels.card);
  const ibanHit = first.hits.find((hit) => hit.value === manifest.sentinels.iban);
  const addressHit = first.hits.find(
    (hit) => hit.kind === "ADDRESS" && first.text.includes(`Address: ${hit.token}`),
  );
  assert.ok(emailHit && cardHit && ibanHit && addressHit);
  assert.ok(first.text.includes(emailHit.token));
  assert.ok(first.text.includes(cardHit.token));
  assert.ok(first.text.includes(ibanHit.token));
  // Filters must not chain across newlines and eat the next label.
  assert.ok(first.text.includes(`Address: ${addressHit.token}`));
  assert.equal(first.text.includes("[[EMAIL_"), false, "defaults to realistic fakes");
  assert.match(
    emailHit.token,
    /@(?:example\.(?:com|org|net)|mail\.example|inbox\.example)$/,
  );
  assert.equal(validateLuhn(cardHit.token), true, "fake card stays Luhn-valid");

  // Re-running with the ledger keeps every value on its existing surrogate.
  const second = anonymize(NOTE, first.hits);
  assert.equal(second.text, first.text);

  // Switching one surrogate off restores only that value; everything else stays masked.
  const selected = applySelection(first.text, first.hits, [emailHit.token]);
  assert.ok(selected.includes(manifest.sentinels.email));
  assert.ok(!selected.includes(manifest.sentinels.card));
  assert.ok(!selected.includes(manifest.sentinels.iban));

  // De-detection is a local operation over the token ledger.
  assert.equal(restore(first.text, first.hits), NOTE);
});

test("provider wire messages and attachments never fall back to raw content", () => {
  const masked = anonymize(NOTE);
  const base = {
    id: "m1",
    role: "user" as const,
    content: NOTE,
    masked: masked.text,
    hits: masked.hits,
  };

  const withFiles = buildWire(
    [
      {
        ...base,
        attachments: [
          {
            name: "note.txt",
            size: NOTE.length,
            content: NOTE,
            masked: masked.text,
            hits: masked.hits,
          },
        ],
      },
    ],
    "openai",
  );
  assert.ok(withFiles.length > 0);
  const serialized = JSON.stringify(withFiles);
  assertNoSentinels(serialized, "provider request");
  const fakeEmail = masked.hits.find((hit) => hit.value === manifest.sentinels.email);
  assert.ok(fakeEmail && serialized.includes(fakeEmail.token));

  // An explicitly empty masked copy means "nothing to send", never the raw copy.
  const emptyMasked = buildWire(
    [
      {
        id: "m2",
        role: "user",
        content: NOTE,
        masked: "",
        attachments: [
          { name: "note.txt", size: NOTE.length, content: NOTE, masked: "" },
        ],
      },
    ],
    "openai",
  );
  assertNoSentinels(JSON.stringify(emptyMasked), "empty-masked provider request");
  assert.ok(!JSON.stringify(emptyMasked).includes("[[EMAIL_1]]"));
  assert.deepEqual(
    buildWire([{ id: "m3", role: "user", content: manifest.sentinels.email, masked: "" }], "openai"),
    [],
  );
});

test("OCR word boxes map to character ranges used for redaction", () => {
  const spans: TextSpan[] = [
    {
      text: "Email:",
      rect: { x: 0.1, y: 0.1, width: 0.1, height: 0.03 },
      source: "ocr",
      confidence: 0.93,
    },
    {
      text: manifest.sentinels.email,
      rect: { x: 0.21, y: 0.1, width: 0.5, height: 0.03 },
      source: "ocr",
      confidence: 0.9,
    },
    {
      text: "Card:",
      rect: { x: 0.1, y: 0.16, width: 0.1, height: 0.03 },
      source: "ocr",
      confidence: 0.91,
    },
    {
      text: manifest.sentinels.card,
      rect: { x: 0.21, y: 0.16, width: 0.4, height: 0.03 },
      source: "ocr",
      confidence: 0.88,
    },
  ];
  const map = buildPageTextMap(spans);
  assert.equal(textFromSpans(spans), map.text);
  assert.equal(map.text, `Email: ${manifest.sentinels.email}\nCard: ${manifest.sentinels.card}`);

  const { text, hits } = anonymize(map.text);
  assertNoSentinels(text, "OCR-masked text");
  assert.equal(hits.length, 2);
  for (const hit of hits) {
    const at = map.text.indexOf(hit.value);
    assert.ok(at >= 0, `${hit.token} maps back to the page text`);
    const rects = rectsForRange(map, at, at + hit.value.length);
    assert.equal(rects.length, 1);
    const [rect] = rects;
    assert.ok(rect.width > 0 && rect.x >= 0 && rect.x + rect.width <= 1.0000001);
  }

  // A partial character range maps to a proportionally narrower word slice.
  const emailStart = map.text.indexOf(manifest.sentinels.email);
  const part = rectsForRange(map, emailStart, emailStart + 4)[0];
  const whole = rectsForRange(
    map,
    emailStart,
    emailStart + manifest.sentinels.email.length,
  )[0];
  assert.equal(part.x, whole.x);
  assert.ok(part.width > 0 && part.width < whole.width);
});

test("reply audit finds known and invented tokens", () => {
  const masked = anonymize(NOTE);
  const email = masked.hits.find((hit) => hit.value === manifest.sentinels.email);
  assert.ok(email);
  const report = scanReply(`Contact ${email.token} or [[EMAIL_9]]`, masked.hits);
  assert.deepEqual(
    report.known.map((hit) => hit.token),
    [email.token],
  );
  assert.deepEqual(report.invented, ["[[EMAIL_9]]"]);
});

test("history helper strips entity values and page text unless opted in", () => {
  const rect = { x: 0.1, y: 0.2, width: 0.3, height: 0.04 };
  const entity: DocumentEntity = {
    id: "entity-1",
    token: "[[EMAIL_1]]",
    kind: "EMAIL",
    value: manifest.sentinels.email,
    occurrences: [{ id: "occ-1", page: 0, rects: [rect], enabled: true, source: "regex" }],
  };
  const stripped = sanitizeHistoryEntities([entity], false);
  assert.equal(stripped[0].value, "");
  assert.equal(stripped[0].token, entity.token);
  assert.deepEqual(stripped[0].occurrences, entity.occurrences);
  assert.equal(entity.value, manifest.sentinels.email, "input is not mutated");
  assertNoSentinels(JSON.stringify(stripped), "saved entities");

  const kept = sanitizeHistoryEntities([entity], true);
  assert.equal(kept[0].value, manifest.sentinels.email);

  const page: DocumentPage = {
    index: 0,
    width: 595,
    height: 842,
    kind: "image",
    text: [
      {
        text: `Email: ${manifest.sentinels.email}`,
        rect,
        source: "ocr",
        confidence: 0.92,
      },
    ],
    images: [
      { id: "face-1", rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 }, kind: "face" },
    ],
  };
  const strippedPages = sanitizeHistoryPages([page], false);
  assertNoSentinels(JSON.stringify(strippedPages), "saved pages");
  assert.deepEqual(strippedPages[0].text, [{ text: "", rect, source: "ocr", confidence: 0.92 }]);
  assert.deepEqual(strippedPages[0].images, page.images);
  assert.ok(page.text[0].text.includes(manifest.sentinels.email), "input is not mutated");
  assert.equal(sanitizeHistoryPages([page], true)[0].text[0].text, page.text[0].text);

  assert.equal(shouldStoreBlob("original", false), false);
  assert.equal(shouldStoreBlob("original", true), true);
  assert.equal(shouldStoreBlob("output", false), true);
  assert.equal(shouldStoreBlob("thumbnail", false), true);
});

test("token ledger stays capped, unique and collision-safe", () => {
  const email: Hit = {
    kind: "EMAIL",
    value: manifest.sentinels.email,
    token: "[[EMAIL_1]]",
  };
  const card: Hit = {
    kind: "CARD",
    value: manifest.sentinels.card,
    token: "[[CARD_1]]",
  };
  const merged = mergeLedger([email], [card, { ...email }]);
  assert.deepEqual(
    merged.map((hit) => hit.token),
    ["[[EMAIL_1]]", "[[CARD_1]]"],
  );

  // Another value cannot steal an existing token.
  const collision = mergeLedger([email], [
    { kind: "EMAIL", value: "other@example.test", token: "[[EMAIL_1]]" },
  ]);
  assert.equal(collision.length, 1);
  assert.equal(collision[0].value, manifest.sentinels.email);

  // An existing value cannot be silently re-pointed at a different token.
  const rekeyed = mergeLedger([email], [{ ...email, token: "[[EMAIL_7]]" }]);
  assert.equal(rekeyed.length, 1);
  assert.equal(rekeyed[0].token, "[[EMAIL_1]]");

  const overflow: Hit[] = Array.from({ length: MAX_LEDGER_ENTRIES + 5 }, (_, index) => ({
    kind: "EMAIL",
    value: `sentinel-${index}@sentinel-leak.example`,
    token: `[[EMAIL_${index + 1}]]`,
  }));
  const capped = mergeLedger([], overflow);
  assert.equal(capped.length, MAX_LEDGER_ENTRIES);
  assert.equal(capped[0].token, "[[EMAIL_6]]");
  assert.equal(capped.at(-1)?.token, `[[EMAIL_${MAX_LEDGER_ENTRIES + 5}]]`);

  const rehydrated = dedupeLedger([
    ...overflow,
    { token: "[[EMAIL_1]]", value: "dup-token@sentinel-leak.example", kind: "EMAIL" },
    { token: "[[EMAIL_999]]", value: overflow[0].value, kind: "EMAIL" },
    { token: "", value: "missing@sentinel-leak.example", kind: "EMAIL" },
    { token: "[[EMAIL_1000]]", value: "", kind: "EMAIL" },
    null,
    "junk",
  ]);
  assert.equal(rehydrated.length, MAX_LEDGER_ENTRIES);
  assert.equal(new Set(rehydrated.map((hit) => hit.token)).size, rehydrated.length);
  assert.equal(new Set(rehydrated.map((hit) => `${hit.kind}:${hit.value}`)).size, rehydrated.length);
  assert.ok(rehydrated.every((hit) => hit.token && hit.value && hit.kind));
});

test("offline OCR model cache stores only model asset URLs", async () => {
  const opened: string[] = [];
  const keys: string[] = [];
  const bodies: number[][] = [];
  const cache = {
    async match(request: string) {
      if (!keys.includes(request)) return undefined;
      return new Response(new Uint8Array([1, 2, 3]));
    },
    async put(request: string, response: Response) {
      keys.push(request);
      bodies.push(Array.from(new Uint8Array(await response.arrayBuffer())));
    },
  };
  const storage = {
    async open(name: string) {
      opened.push(name);
      return cache;
    },
  };
  const fetchImpl = (async () => new Response(new Uint8Array([4, 5, 6]), { status: 200 })) as unknown as typeof fetch;

  const url = "https://cdn.example.invalid/ocr/eng.traineddata";
  await fetchCachedBytes(url, "OCR model", { cacheStorage: storage, fetchImpl });
  await fetchCachedBytes(url, "OCR model", { cacheStorage: storage, fetchImpl });

  assert.deepEqual(opened, [MODEL_CACHE_NAME, MODEL_CACHE_NAME]);
  assert.deepEqual(keys, [url]);
  assert.deepEqual(bodies, [[4, 5, 6]]);
  assertNoSentinels(JSON.stringify({ keys, bodies }), "model cache");
});

test("image-only PDF assembly embeds rasters and scrubbed metadata", async () => {
  const jpeg = new Uint8Array(readFileSync(new URL("blank_page.jpg", FIXTURES)));
  const pdf = await assembleRedactedPdf([
    { jpeg, width: 595, height: 842 },
    { jpeg, width: 595, height: 842 },
  ]);
  const raw = Buffer.from(pdf).toString("latin1");
  assert.ok(raw.startsWith("%PDF-"));
  assertNoSentinels(raw, "assembled PDF");
  for (const needle of ["/Annots", "/EmbeddedFiles", "/JavaScript", "/OpenAction", "/Font", "/URI"]) {
    assert.ok(!raw.includes(needle), `redacted PDF still contains ${needle}`);
  }

  const doc = await PDFDocument.load(pdf);
  assert.equal(doc.getPageCount(), 2);
  assert.equal(doc.getTitle(), "");
  assert.equal(doc.getAuthor(), "");
  assert.equal(doc.getSubject(), "");
  assert.equal(doc.getKeywords(), "");
  assert.equal(doc.getCreator(), "Kryptos");
  // pdf-lib stamps its own producer string on save; it carries no user data.
  assert.match(doc.getProducer() ?? "", /^pdf-lib\b/);
  assert.deepEqual(doc.getPage(0).getSize(), { width: 595, height: 842 });
});

function fakeCanvasContext() {
  const fills: { x: number; y: number; width: number; height: number; style: string }[] = [];
  const texts: string[] = [];
  const ctx = {
    fillStyle: "",
    font: "",
    textBaseline: "",
    save() {},
    restore() {},
    measureText(text: string) {
      return { width: text.length * 6 };
    },
    getImageData() {
      return { data: new Uint8ClampedArray([250, 240, 230, 255]) };
    },
    fillRect(x: number, y: number, width: number, height: number) {
      fills.push({ x, y, width, height, style: String(this.fillStyle) });
    },
    fillText(text: string) {
      texts.push(text);
    },
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, fills, texts };
}

test("page renderer draws enabled tokens and face/manual boxes only", () => {
  const images: ImageRegion[] = [
    {
      id: "face-1",
      kind: "face",
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      label: "Face 1",
    },
    {
      id: "manual-1",
      kind: "manual",
      rect: { x: 0.55, y: 0.55, width: 0.2, height: 0.1 },
      label: "Manual box 1",
    },
    {
      id: "image-1",
      kind: "image",
      rect: { x: 0, y: 0, width: 1, height: 1 },
      label: "Original image",
    },
  ];
  const page: DocumentPage = {
    index: 0,
    width: 400,
    height: 400,
    kind: "image",
    text: [],
    images,
  };
  const entities: DocumentEntity[] = [
    {
      id: "entity-1",
      token: "[[EMAIL_1]]",
      kind: "EMAIL",
      value: manifest.sentinels.email,
      occurrences: [
        {
          id: "occ-1",
          page: 0,
          rects: [{ x: 0.1, y: 0.35, width: 0.5, height: 0.04 }],
          enabled: true,
        },
      ],
    },
    {
      id: "entity-2",
      token: "[[CARD_1]]",
      kind: "CARD",
      value: manifest.sentinels.card,
      occurrences: [
        {
          id: "occ-2",
          page: 0,
          rects: [{ x: 0.1, y: 0.45, width: 0.45, height: 0.04 }],
          enabled: true,
        },
      ],
    },
  ];

  const enabled = fakeCanvasContext();
  drawRedactedPage(enabled.ctx, 0, page, entities, new Set(), 400, 400);
  assert.deepEqual(enabled.texts, ["[[EMAIL_1]]", "[[CARD_1]]"]);
  assertNoSentinels(enabled.texts.join("\n"), "rendered token layer");
  const darkFills = enabled.fills.filter((fill) => fill.style.includes("rgba(15, 23, 42"));
  assert.equal(darkFills.length, 2, "face and manual regions are covered");
  const patchFills = enabled.fills.filter((fill) => fill.style === "rgb(250, 240, 230)");
  assert.equal(patchFills.length, 2, "one opaque patch per enabled entity box");
  assert.ok(
    enabled.fills.every((fill) => !(fill.width === 400 && fill.height === 400)),
    "kind=image regions are not drawn over the whole page",
  );

  const disabled = fakeCanvasContext();
  drawRedactedPage(
    disabled.ctx,
    0,
    page,
    entities,
    new Set(["[[EMAIL_1]]", "[[CARD_1]]"]),
    400,
    400,
  );
  assert.deepEqual(disabled.texts, []);
  assert.equal(
    disabled.fills.filter((fill) => fill.style.includes("rgba(15, 23, 42")).length,
    2,
  );
  assert.equal(
    disabled.fills.filter((fill) => fill.style === "rgb(250, 240, 230)").length,
    0,
  );
});
