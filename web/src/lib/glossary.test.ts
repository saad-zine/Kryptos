import assert from "node:assert/strict";
import test from "node:test";
import { anonymize } from "./anonymize.ts";
import {
  addGlossaryEntry,
  glossarySpans,
  removeGlossaryEntry,
  sanitizeGlossary,
  type GlossaryEntry,
} from "./glossary.ts";

test("glossary terms add, update, remove and stay capped", () => {
  let entries: GlossaryEntry[] = [];
  entries = addGlossaryEntry(entries, "  Atlas   Conseil ", "ORG");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].term, "Atlas Conseil");
  assert.equal(entries[0].kind, "ORG");
  const firstId = entries[0].id;

  entries = addGlossaryEntry(entries, "atlas conseil", "PERSON");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, firstId);
  assert.equal(entries[0].kind, "PERSON");

  entries = addGlossaryEntry(entries, "Kestrel", "ORG");
  assert.equal(entries.length, 2);
  entries = addGlossaryEntry(entries, "x", "ORG");
  assert.equal(entries.length, 2, "too-short terms are ignored");
  entries = removeGlossaryEntry(entries, firstId);
  assert.deepEqual(
    entries.map((entry) => entry.term),
    ["Kestrel"],
  );

  const capped = addGlossaryEntry(
    [
      { id: "g:a1", term: "A1", kind: "ORG" },
      { id: "g:a2", term: "A2", kind: "ORG" },
    ],
    "A3",
    "ORG",
    {},
    2,
  );
  assert.deepEqual(
    capped.map((entry) => entry.term),
    ["A2", "A3"],
  );
});

test("sanitizeGlossary survives malformed storage and dedupes", () => {
  const raw = [
    null,
    { term: "Atlas", kind: "BOGUS" },
    { term: "  Atlas  ", kind: "ORG" },
    { term: "atlas", kind: "ORG", caseSensitive: true },
    { term: "Nour", kind: "PERSON" },
    { term: "", kind: "PERSON" },
  ];
  const entries = sanitizeGlossary(raw);
  assert.equal(entries.length, 2);
  assert.equal(entries.find((entry) => entry.term === "Atlas")?.caseSensitive, true);
  assert.equal(entries.find((entry) => entry.term === "Nour")?.kind, "PERSON");
  assert.deepEqual(sanitizeGlossary("not-an-array"), []);
});

test("glossary spans respect word boundaries, whitespace and case", () => {
  const entries: GlossaryEntry[] = [
    { id: "g:atlas conseil", term: "Atlas Conseil", kind: "ORG" },
    { id: "g:kestrel", term: "Kestrel", kind: "ORG", caseSensitive: true },
  ];
  const text = "Atlas\u00a0 Conseil met kestrel and Kestrel; Atlasian stays.";
  const spans = glossarySpans(text, entries);
  assert.deepEqual(
    spans.map((span) => text.slice(span.start, span.end)),
    ["Atlas\u00a0 Conseil", "Kestrel"],
  );
  assert.ok(spans.every((span) => span.source === "glossary"));
  assert.equal(glossarySpans("", entries).length, 0);
});

test("glossary spans feed anonymize and win over overlapping terms", () => {
  const entries: GlossaryEntry[] = [
    { id: "g:kestrel", term: "Kestrel", kind: "ORG" },
    { id: "g:kestrel project", term: "Kestrel Project", kind: "ORG" },
  ];
  const text = "The Kestrel Project is active; Kestrel stays.";
  const spans = glossarySpans(text, entries);
  assert.deepEqual(
    spans.map((span) => text.slice(span.start, span.end)),
    ["Kestrel Project", "Kestrel"],
  );
  const result = anonymize(text, [], false, spans, [], "placeholder");
  assert.equal(result.text, "The [[ORG_1]] is active; [[ORG_2]] stays.");
  const org = result.hits.find((hit) => hit.token === "[[ORG_1]]");
  assert.equal(org?.source, "glossary");
  assert.equal(org?.kind, "ORG");
});

test("glossary spans take precedence over overlapping model spans", () => {
  const entries: GlossaryEntry[] = [{ id: "g:atlas", term: "Atlas", kind: "ORG" }];
  const text = "Atlas";
  const result = anonymize(
    text,
    [],
    false,
    [
      ...glossarySpans(text, entries),
      { start: 0, end: 5, kind: "PERSON", score: 0.9, source: "model" },
    ],
    [],
    "placeholder",
  );
  assert.equal(result.text, "[[ORG_1]]");
  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0].source, "glossary");
  assert.equal(result.hits[0].kind, "ORG");
});
