// Shareable review/audit report.
//
// The report proves what the pipeline did (detectors used, categories hidden
// or kept, residual-risk checks) without embedding raw entity values. Residual
// findings appear as masked previews only. Everything is built locally and the
// caller decides whether to download the file.

import { ENTITY_KINDS, type EntityKind } from "./anonymize.ts";
import { CATEGORY_LABELS } from "./anonymize-decisions.ts";
import {
  maskFindingValue,
  type ResidualCategory,
  type ResidualFinding,
} from "./residual-risk.ts";

export const AUDIT_REPORT_VERSION = 1;

export type AuditEntityInput = {
  token: string;
  kind: EntityKind;
  value: string;
  occurrences: number;
  source?: string;
  score?: number;
  redact: boolean;
  replacement?: string;
  effectiveKind?: EntityKind;
};

export type AuditReportInput = {
  title: string;
  generatedAt?: number;
  entities: AuditEntityInput[];
  residual?: ResidualFinding[];
  glossaryCount?: number;
  suppressedCount?: number;
  detector?: { model?: string; online?: boolean; ms?: number };
  document?: { pageCount?: number; kind?: string };
};

export type AuditCategorySummary = {
  kind: EntityKind;
  total: number;
  hidden: number;
  kept: number;
};

export type AuditResidualItem = {
  category: ResidualCategory;
  label: string;
  severity: "high" | "medium";
  reason: string;
  preview: string;
};

export type AuditReport = {
  version: number;
  title: string;
  generatedAt: string;
  processing: {
    mode: string;
    local: boolean;
    onlineDetector: boolean;
    model?: string;
    ms?: number;
    documentPages?: number;
    documentKind?: string;
  };
  totals: {
    entities: number;
    occurrences: number;
    hidden: number;
    kept: number;
    renamed: number;
    reclassified: number;
  };
  categories: AuditCategorySummary[];
  detectors: { source: string; entities: number }[];
  residual: {
    count: number;
    findings: AuditResidualItem[];
  };
  localRules: {
    glossaryTerms: number;
    suppressedValues: number;
  };
  notes: string[];
};

const TOKEN_LIKE_RE = /^\[\[[A-Z]+_\d+\]\]$/;

function cleanTitle(title: string): string {
  return title.replace(/\s+/g, " ").trim() || "Untitled";
}

export function buildAuditReport(input: AuditReportInput): AuditReport {
  const categories = new Map<EntityKind, AuditCategorySummary>();
  const detectors = new Map<string, number>();
  let occurrences = 0;
  let hidden = 0;
  let renamed = 0;
  let reclassified = 0;

  for (const entity of input.entities) {
    const kind = entity.effectiveKind ?? entity.kind;
    const summary = categories.get(kind) ?? { kind, total: 0, hidden: 0, kept: 0 };
    summary.total += 1;
    if (entity.redact) summary.hidden += 1;
    else summary.kept += 1;
    categories.set(kind, summary);
    occurrences += Math.max(0, Math.floor(entity.occurrences));
    if (entity.redact) hidden += 1;
    if (entity.effectiveKind && entity.effectiveKind !== entity.kind) reclassified += 1;
    const replacement = entity.replacement?.trim();
    if (
      entity.redact &&
      replacement &&
      replacement !== entity.token &&
      !TOKEN_LIKE_RE.test(replacement)
    ) {
      renamed += 1;
    }
    const source = entity.source?.trim() || "unknown";
    detectors.set(source, (detectors.get(source) ?? 0) + 1);
  }

  const onlineDetector = [...detectors.keys()].includes("groq");
  const residualItems: AuditResidualItem[] = (input.residual ?? []).map((finding) => ({
    category: finding.category,
    label: finding.label,
    severity: finding.severity,
    reason: finding.reason,
    preview: maskFindingValue(finding.value),
  }));

  const processing: AuditReport["processing"] = {
    mode: onlineDetector ? "local + online detector" : "on-device",
    local: true,
    onlineDetector,
  };
  if (input.detector?.model) processing.model = input.detector.model;
  if (typeof input.detector?.ms === "number") processing.ms = Math.round(input.detector.ms);
  if (input.document?.pageCount) processing.documentPages = input.document.pageCount;
  if (input.document?.kind) processing.documentKind = input.document.kind;

  const notes = [
    "Automated detection and the residual-risk scan are heuristics and do not guarantee that every sensitive value was removed.",
    "Review the exported document before sharing it.",
    "Raw entity values are not included in this report; residual findings are masked previews.",
  ];
  if (onlineDetector) {
    notes.push(
      "The optional online Groq detector was used for some spans, so document text was sent to Groq for detection.",
    );
  }
  if (residualItems.length > 0) {
    notes.push(
      `The residual scan flagged ${residualItems.length} item(s). Check them against the original context before sharing.`,
    );
  }

  const categoriesOut = ENTITY_KINDS.map((kind) => categories.get(kind)).filter(
    (summary): summary is AuditCategorySummary => Boolean(summary),
  );
  const detectorsOut = [...detectors.entries()]
    .map(([source, entities]) => ({ source, entities }))
    .sort((a, b) => b.entities - a.entities || a.source.localeCompare(b.source));

  return {
    version: AUDIT_REPORT_VERSION,
    title: cleanTitle(input.title),
    generatedAt: new Date(input.generatedAt ?? Date.now()).toISOString(),
    processing,
    totals: {
      entities: input.entities.length,
      occurrences,
      hidden,
      kept: input.entities.length - hidden,
      renamed,
      reclassified,
    },
    categories: categoriesOut,
    detectors: detectorsOut,
    residual: { count: residualItems.length, findings: residualItems },
    localRules: {
      glossaryTerms: Math.max(0, Math.floor(input.glossaryCount ?? 0)),
      suppressedValues: Math.max(0, Math.floor(input.suppressedCount ?? 0)),
    },
    notes,
  };
}

function mdCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

export function formatAuditReportMarkdown(report: AuditReport): string {
  const lines: string[] = [];
  lines.push("# Kryptos review report", "");
  lines.push(`- **Reviewed item:** ${mdCell(report.title)}`);
  lines.push(`- **Generated:** ${report.generatedAt}`);
  lines.push(`- **Processing:** ${report.processing.mode}`);
  lines.push(
    `- **Online detector:** ${report.processing.onlineDetector ? "used for flagged spans" : "not used"}`,
  );
  if (report.processing.model) {
    lines.push(`- **Detector:** ${mdCell(report.processing.model)}`);
  }
  if (report.processing.documentPages) {
    lines.push(
      `- **Source:** ${report.processing.documentPages} page(s)${
        report.processing.documentKind ? ` (${mdCell(report.processing.documentKind)})` : ""
      }`,
    );
  }
  lines.push("", "## Detection summary", "");
  lines.push(
    `- Entities: ${report.totals.entities} (${report.totals.hidden} hidden, ${report.totals.kept} kept in clear)`,
  );
  lines.push(`- Occurrences: ${report.totals.occurrences}`);
  lines.push("");

  if (report.categories.length > 0) {
    lines.push("| Category | Hidden | Kept | Total |");
    lines.push("| --- | ---: | ---: | ---: |");
    for (const category of report.categories) {
      lines.push(
        `| ${mdCell(CATEGORY_LABELS[category.kind] ?? category.kind)} | ${category.hidden} | ${category.kept} | ${category.total} |`,
      );
    }
    lines.push("");
  }

  if (report.detectors.length > 0) {
    lines.push("| Detector | Entities |");
    lines.push("| --- | ---: |");
    for (const detector of report.detectors) {
      lines.push(`| ${mdCell(detector.source)} | ${detector.entities} |`);
    }
    lines.push("");
  }

  lines.push("## Review choices", "");
  lines.push(`- Renamed with a custom label: ${report.totals.renamed}`);
  lines.push(`- Reclassified to another category: ${report.totals.reclassified}`);
  lines.push(`- Kept in clear: ${report.totals.kept}`);
  lines.push("");

  lines.push("## Residual risk scan", "");
  if (report.residual.count === 0) {
    lines.push("No obvious identifiers were left in clear by the heuristic scan.");
  } else {
    lines.push(
      `${report.residual.count} item(s) still need a manual check. Previews are masked.`,
      "",
      "| Type | Severity | Preview | Why flagged |",
      "| --- | --- | --- | --- |",
    );
    for (const item of report.residual.findings) {
      lines.push(
        `| ${mdCell(item.label)} | ${item.severity} | ${mdCell(item.preview)} | ${mdCell(item.reason)} |`,
      );
    }
  }
  lines.push("");

  lines.push("## Local rules", "");
  lines.push(`- Custom glossary terms: ${report.localRules.glossaryTerms}`);
  lines.push(`- Locally suppressed values (kept before): ${report.localRules.suppressedValues}`);
  lines.push("");

  lines.push("## Notes", "");
  for (const note of report.notes) lines.push(`- ${note}`);
  lines.push("");
  return lines.join("\n");
}

export function formatAuditReportJson(report: AuditReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export function formatAuditReport(
  report: AuditReport,
  format: "markdown" | "json" = "markdown",
): string {
  return format === "json" ? formatAuditReportJson(report) : formatAuditReportMarkdown(report);
}

export function auditReportFilename(title: string, extension: "md" | "json" = "md"): string {
  const base =
    cleanTitle(title)
      .replace(/[\\/:*?"<>|]+/g, "-")
      .replace(/\.\w+$/, "")
      .slice(0, 80) || "document";
  return `${base}.review.${extension}`;
}
