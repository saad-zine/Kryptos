import assert from "node:assert/strict";
import test from "node:test";
import type { Hit } from "./anonymize.ts";
import type { DocumentEntity } from "./document-model.ts";
import {
  applyDecisionsToEntities,
  applyDecisionsToText,
  defaultTokenForKind,
  disabledTokens,
  previewSegments,
  setCategoryDecision,
  type DecisionMap,
} from "./anonymize-decisions.ts";

const HITS: Hit[] = [
  { token: "[[PERSON_1]]", value: "Nour El Amrani", kind: "PERSON", source: "regex" },
  { token: "[[PERSON_10]]", value: "Nour", kind: "PERSON", source: "regex" },
  { token: "[[EMAIL_1]]", value: "nour@example.test", kind: "EMAIL", source: "regex" },
];

test("kept values are restored and renamed values use the custom label", () => {
  const text = "[[PERSON_1]] / [[PERSON_10]] / [[EMAIL_1]]";
  const decisions: DecisionMap = {
    "[[PERSON_1]]": { redact: true, replacement: "Candidate A" },
    "[[PERSON_10]]": { redact: false },
  };
  const out = applyDecisionsToText(text, HITS, decisions);
  assert.equal(out, "Candidate A / Nour / [[EMAIL_1]]");
  // A replacement that looks like a token must not be re-expanded.
  const tricky = applyDecisionsToText("[[PERSON_1]]", HITS, {
    "[[PERSON_1]]": { redact: true, replacement: "[[EMAIL_1]]" },
  });
  assert.equal(tricky, "[[EMAIL_1]]");
});

test("preview segments distinguish redacted, kept and original views", () => {
  const text = "Hi [[PERSON_1]], mail [[EMAIL_1]]";
  const decisions: DecisionMap = {
    "[[PERSON_1]]": { redact: true, replacement: "[Name]" },
    "[[EMAIL_1]]": { redact: false },
  };
  const redacted = previewSegments(text, HITS, decisions, false);
  assert.equal(redacted.map((part) => part.text).join(""), "Hi [Name], mail nour@example.test");
  assert.equal(redacted.find((part) => part.text === "[Name]")?.redacted, true);
  assert.equal(redacted.find((part) => part.text === "nour@example.test")?.redacted, false);

  const original = previewSegments(text, HITS, decisions, true);
  assert.equal(
    original.map((part) => part.text).join(""),
    "Hi Nour El Amrani, mail nour@example.test",
  );
  assert.equal(original.find((part) => part.text === "Nour El Amrani")?.redacted, true);
});

test("document entities carry enabled flags, replacement labels and categories", () => {
  const entities: DocumentEntity[] = [
    {
      id: "[[PERSON_1]]",
      token: "[[PERSON_1]]",
      kind: "PERSON",
      value: "Nour El Amrani",
      occurrences: [
        { id: "o1", page: 0, rects: [], enabled: true },
        { id: "o2", page: 1, rects: [], enabled: true },
      ],
    },
    {
      id: "[[EMAIL_1]]",
      token: "[[EMAIL_1]]",
      kind: "EMAIL",
      value: "nour@example.test",
      occurrences: [{ id: "o3", page: 0, rects: [], enabled: true }],
    },
  ];
  const decisions: DecisionMap = {
    "[[PERSON_1]]": { redact: true, replacement: " Candidate ", kind: "ORG" },
    "[[EMAIL_1]]": { redact: false },
  };
  const result = applyDecisionsToEntities(entities, decisions);
  assert.equal(result[0].replacement, "Candidate");
  assert.equal(result[0].kind, "ORG");
  assert.ok(result[0].occurrences.every((occurrence) => occurrence.enabled));
  assert.equal(result[1].replacement, undefined);
  assert.equal(result[1].occurrences[0].enabled, false);
  assert.deepEqual(disabledTokens(decisions), ["[[EMAIL_1]]"]);
});

test("category toggles respect reclassified entities and reuse free tokens", () => {
  const entities = [
    { token: "[[PERSON_1]]", kind: "PERSON" as const },
    { token: "[[PERSON_2]]", kind: "PERSON" as const },
  ];
  const decisions: DecisionMap = {
    "[[PERSON_2]]": { redact: true, kind: "ORG" },
  };
  const hidden = setCategoryDecision(decisions, entities, "PERSON", false);
  assert.equal(hidden["[[PERSON_1]]"].redact, false);
  assert.equal(hidden["[[PERSON_2]]"].redact, true);
  assert.equal(hidden["[[PERSON_2]]"].kind, "ORG");
  assert.equal(defaultTokenForKind("PERSON", ["[[PERSON_1]]", "[[PERSON_2]]"]), "[[PERSON_3]]");
  assert.equal(defaultTokenForKind("ORG", []), "[[ORG_1]]");
});
