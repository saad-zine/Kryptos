import assert from "node:assert/strict";
import test from "node:test";
import { anonymize } from "./anonymize.ts";
import { glossarySpans } from "./glossary.ts";
import {
  addSuppressed,
  isSuppressed,
  removeSuppressed,
  sanitizeSuppressed,
  suppressedValues,
  type SuppressedValue,
} from "./feedback.ts";

test("suppressed values dedupe case-insensitively and stay capped", () => {
  let entries: SuppressedValue[] = [];
  entries = addSuppressed(entries, "  AC  Milan ", "ORG", 1);
  assert.equal(entries[0].value, "AC Milan");
  assert.equal(entries[0].key, "ac milan");

  entries = addSuppressed(entries, "ac milan", "ORG", 2);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].at, 2);

  entries = addSuppressed(entries, "x", "ORG");
  assert.equal(entries.length, 1, "single-character values are ignored");

  entries = addSuppressed(entries, "Atlas", "ORG", 3);
  entries = removeSuppressed(entries, "AC MILAN");
  assert.deepEqual(suppressedValues(entries), ["Atlas"]);
  assert.equal(isSuppressed("atlas", entries), true);

  const capped = addSuppressed(
    [
      { value: "One", key: "one", kind: "ORG", at: 1 },
      { value: "Two", key: "two", kind: "ORG", at: 2 },
    ],
    "Three",
    "ORG",
    3,
    2,
  );
  assert.deepEqual(suppressedValues(capped), ["Two", "Three"]);
});

test("sanitizeSuppressed drops malformed entries and rebuilds keys", () => {
  const entries = sanitizeSuppressed([
    null,
    { value: "AC Milan", kind: "NOPE" },
    { value: "  AC   Milan ", kind: "ORG", at: 5 },
    { value: "ac milan", kind: "ORG", at: 9, key: "stale" },
    { value: " ", kind: "ORG" },
  ]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].value, "ac milan");
  assert.equal(entries[0].key, "ac milan");
  assert.equal(entries[0].at, 9);
  assert.deepEqual(sanitizeSuppressed({}), []);
});

test("suppressed values stay in clear while other PII is still masked", () => {
  const text =
    "Atlas Conseil contact: nour@example.test or +212 612345679.";
  const suppressed = ["atlas conseil", "nour@example.test"];
  const result = anonymize(text, [], false, [], suppressed);
  assert.ok(result.text.includes("Atlas Conseil"));
  assert.ok(result.text.includes("nour@example.test"));
  assert.ok(!result.text.includes("+212 612345679"));
  const visibleTokens = result.hits
    .map((hit) => hit.token)
    .filter((token) => result.text.includes(token));
  const phone = result.hits.find((hit) => hit.kind === "PHONE");
  assert.ok(phone);
  assert.ok(visibleTokens.includes(phone.token));
  assert.equal(visibleTokens.some((token) => token.includes("Atlas Conseil")), false);
  assert.equal(visibleTokens.some((token) => token.includes("nour@example.test")), false);
  // The same value under a different casing is also suppressed.
  const again = anonymize("Atlas is here.", [], true, [], ["atlas"]);
  assert.equal(again.text, "Atlas is here.");
  assert.equal(again.hits.length, 0);
});

test("suppression filters glossary hits and strict-mode single words", () => {
  const text = "Kestrel is here.";
  const glossary = glossarySpans(text, [
    { id: "g:kestrel", term: "Kestrel", kind: "ORG" },
  ]);
  assert.equal(glossary.length, 1);
  const result = anonymize(text, [], false, glossary, ["kestrel"]);
  assert.equal(result.text, "Kestrel is here.");
  assert.equal(result.hits.length, 0);

  const strictResult = anonymize(text, [], true, [], ["Kestrel"]);
  assert.equal(strictResult.text, "Kestrel is here.");
  assert.equal(strictResult.hits.length, 0);
});
