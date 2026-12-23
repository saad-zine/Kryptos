import assert from "node:assert/strict";
import test from "node:test";
import {
  auditReportFilename,
  buildAuditReport,
  formatAuditReport,
  formatAuditReportJson,
  formatAuditReportMarkdown,
  type AuditReportInput,
} from "./audit-report.ts";
import { maskFindingValue, type ResidualFinding } from "./residual-risk.ts";

const RESIDUAL: ResidualFinding = {
  category: "email",
  label: "Email address",
  value: "secret@example.test",
  index: 10,
  severity: "high",
  reason: "Email address left in clear",
};

const INPUT: AuditReportInput = {
  title: "Intake | Q1.pdf",
  generatedAt: Date.UTC(2026, 2, 14, 9, 30),
  entities: [
    {
      token: "[[PERSON_1]]",
      kind: "PERSON",
      value: "Elena Voss",
      occurrences: 2,
      source: "model",
      redact: true,
      replacement: "Candidate A",
    },
    {
      token: "[[ORG_1]]",
      kind: "ORG",
      value: "Northwind Clinic",
      occurrences: 1,
      source: "model",
      redact: false,
    },
    {
      token: "[[EMAIL_1]]",
      kind: "EMAIL",
      value: "elena.voss@northwind.clinic",
      occurrences: 3,
      source: "glossary",
      redact: true,
      replacement: "[[EMAIL_1]]",
      effectiveKind: "ID",
    },
    {
      token: "[[PHONE_1]]",
      kind: "PHONE",
      value: "+1 415 555 0148",
      occurrences: 1,
      source: "groq",
      redact: true,
    },
  ],
  residual: [RESIDUAL],
  glossaryCount: 4,
  suppressedCount: 2,
  detector: { model: "privacy-filter-v2", online: true, ms: 123.6 },
};

test("buildAuditReport aggregates totals, categories and detectors", () => {
  const report = buildAuditReport(INPUT);
  assert.equal(report.version, 1);
  assert.equal(report.title, "Intake | Q1.pdf");
  assert.equal(report.generatedAt, "2026-03-14T09:30:00.000Z");
  assert.equal(report.processing.mode, "local + online detector");
  assert.equal(report.processing.onlineDetector, true);
  assert.equal(report.processing.ms, 124);
  assert.deepEqual(report.totals, {
    entities: 4,
    occurrences: 7,
    hidden: 3,
    kept: 1,
    renamed: 1,
    reclassified: 1,
  });
  assert.deepEqual(
    report.categories.map((category) => [
      category.kind,
      category.hidden,
      category.kept,
      category.total,
    ]),
    [
      ["PERSON", 1, 0, 1],
      ["ORG", 0, 1, 1],
      ["PHONE", 1, 0, 1],
      ["ID", 1, 0, 1],
    ],
  );
  assert.deepEqual(report.detectors, [
    { source: "model", entities: 2 },
    { source: "glossary", entities: 1 },
    { source: "groq", entities: 1 },
  ]);
  assert.equal(report.localRules.glossaryTerms, 4);
  assert.equal(report.localRules.suppressedValues, 2);
  assert.equal(report.residual.count, 1);
  assert.equal(report.residual.findings[0].preview, maskFindingValue(RESIDUAL.value));
  assert.ok(report.notes.some((note) => note.includes("Groq")));
  assert.ok(report.notes.some((note) => note.includes("residual scan flagged 1")));
});

test("offline reports stay on-device and handle empty input", () => {
  const report = buildAuditReport({
    title: "  ",
    generatedAt: 0,
    entities: [],
  });
  assert.equal(report.title, "Untitled");
  assert.equal(report.processing.mode, "on-device");
  assert.equal(report.processing.onlineDetector, false);
  assert.equal(report.totals.entities, 0);
  assert.equal(report.residual.count, 0);
  const md = formatAuditReportMarkdown(report);
  assert.ok(md.includes("No obvious identifiers were left in clear by the heuristic scan."));
  assert.ok(!md.includes("Groq"));
});

test("reports never contain raw entity or residual values", () => {
  const report = buildAuditReport(INPUT);
  const md = formatAuditReport(report, "markdown");
  const json = formatAuditReportJson(report);
  const forbidden = [
    "Elena Voss",
    "Northwind Clinic",
    "elena.voss@northwind.clinic",
    "+1 415 555 0148",
    "secret@example.test",
  ];
  for (const value of forbidden) {
    assert.ok(!md.includes(value), `markdown leaked ${value}`);
    assert.ok(!json.includes(value), `json leaked ${value}`);
  }
  assert.ok(md.includes("Candidate A") === false, "custom labels are also omitted");
  assert.ok(md.includes("Intake \\| Q1.pdf"), "markdown table pipes are escaped");
  assert.ok(md.includes("| Email address | high |"));
  assert.ok(md.includes(maskFindingValue(RESIDUAL.value)));
  const parsed = JSON.parse(json) as { totals: { entities: number } };
  assert.equal(parsed.totals.entities, 4);
  assert.ok(!json.includes('"value"'), "no raw value fields in JSON output");
});

test("audit filename is filesystem-safe", () => {
  assert.equal(auditReportFilename("Q1 report.pdf"), "Q1 report.review.md");
  assert.equal(
    auditReportFilename('My/Report: "Q1".pdf', "json"),
    "My-Report- -Q1-.review.json",
  );
  assert.equal(auditReportFilename("   "), "Untitled.review.md");
});
