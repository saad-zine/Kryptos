import assert from "node:assert/strict";
import test from "node:test";
import type { Hit } from "./anonymize.ts";
import {
  maskFindingValue,
  scanResidualRisk,
  scanReviewedOutput,
} from "./residual-risk.ts";
import type { DecisionMap } from "./anonymize-decisions.ts";

test("masked tokens and ordinary prose produce no residual findings", () => {
  const text =
    "Please review the intake for [[PERSON_1]] at [[ORG_1]]. Mail [[EMAIL_1]], card [[CARD_1]], date [[DATE_1]], address [[ADDRESS_1]].";
  assert.deepEqual(scanResidualRisk(text), []);
});

test("flags high-signal identifiers left in clear", () => {
  const text =
    "Mail leak@example.test, call +1 415 555 0148, IP 10.4.12.88, @" +
    "nour_dev, IBAN MA64 0001 0001 0001 0001 0001 0001. Dr. Marcus Hale, CIN: AB123456, ref 123456789.";
  const findings = scanResidualRisk(text);
  const categories = new Set(findings.map((finding) => finding.category));
  for (const expected of [
    "email",
    "phone",
    "ip",
    "handle",
    "iban",
    "titled-name",
    "labeled-id",
    "id-number",
  ]) {
    assert.ok(categories.has(expected as never), `expected ${expected}`);
  }
  assert.equal(findings.find((finding) => finding.category === "email")?.value, "leak@example.test");
  assert.equal(
    findings.find((finding) => finding.category === "handle")?.value,
    "@nour_dev",
  );
  assert.equal(
    findings.find((finding) => finding.category === "titled-name")?.value,
    "Dr. Marcus Hale",
  );
});

test("dates, year ranges and short numbers are not flagged", () => {
  assert.deepEqual(scanResidualRisk("Appointment 2026-03-14, period 2019-2024, 42 items."), []);
  assert.deepEqual(scanResidualRisk("Le 14/03/2026 à 9h."), []);
});

test("distinguishes contiguous 8-digit IDs from 10-digit phones", () => {
  const id = scanResidualRisk("Reference 12345678.");
  assert.equal(id.length, 1);
  assert.equal(id[0].category, "id-number");
  assert.equal(id[0].severity, "medium");

  const phone = scanResidualRisk("Call 0612345678 now.");
  assert.equal(phone.length, 1);
  assert.equal(phone[0].category, "phone");
  assert.equal(phone[0].severity, "high");
});

test("tokens, deliberate keeps and custom labels are ignored", () => {
  const options = {
    ignoreValues: ["kept@example.test", "Dr. Marcus Hale"],
    ignoreLabels: ["Candidate A"],
  };
  const text =
    "Kept kept@example.test, [[PERSON_1]], Candidate A, leaked@example.test.";
  const findings = scanResidualRisk(text, options);
  assert.deepEqual(
    findings.map((finding) => finding.value),
    ["leaked@example.test"],
  );
});

test("scanReviewedOutput ignores hits the reviewer kept or renamed", () => {
  const text = "Kept kept@example.test; sent leak@example.test; label Candidate A.";
  const hits: Hit[] = [
    { token: "[[EMAIL_1]]", value: "kept@example.test", kind: "EMAIL", source: "regex" },
    { token: "[[EMAIL_2]]", value: "leak@example.test", kind: "EMAIL", source: "regex" },
  ];
  const decisions: DecisionMap = {
    "[[EMAIL_1]]": { redact: false },
    "[[EMAIL_2]]": { redact: true, replacement: "Candidate A" },
  };
  const findings = scanReviewedOutput(text, hits, decisions);
  // leak@example.test is the raw value of a hit that was replaced, so it only
  // appears if the caller passed text that still contains it; the mask covers
  // tokens/labels, not values that should already be gone.
  assert.deepEqual(
    findings.map((finding) => finding.value),
    ["leak@example.test"],
  );
  const clean = scanReviewedOutput(
    "Kept kept@example.test; sent Candidate A.",
    hits,
    decisions,
  );
  assert.deepEqual(clean, []);
});

test("maskFindingValue hides the middle and limits the number of findings", () => {
  const masked = maskFindingValue("leak@example.test");
  assert.ok(!masked.includes("leak@example.test"));
  assert.ok(masked.includes("•"));
  assert.equal(maskFindingValue("ab"), "••");
  assert.equal(maskFindingValue(""), "");

  const many = Array.from({ length: 10 }, (_, index) => `u${index}@example.test`).join(" ");
  const limited = scanResidualRisk(many, { limit: 3 });
  assert.equal(limited.length, 3);
  assert.equal(scanResidualRisk("   ").length, 0);
});
