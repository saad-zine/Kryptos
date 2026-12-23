// Residual-risk scan for reviewed output.
//
// Detection has known recall gaps (open-class names, rare identifiers), so
// after the user's review we scan the text that will actually leave for
// high-signal shapes that are still in clear. This is a conservative heuristic
// meant to prompt a manual check, not a guarantee that nothing was missed.

import type { Hit } from "./anonymize.ts";
import type { DecisionMap } from "./anonymize-decisions.ts";

export const RESIDUAL_CATEGORIES = [
  "email",
  "iban",
  "handle",
  "titled-name",
  "ip",
  "phone",
  "labeled-id",
  "id-number",
] as const;

export type ResidualCategory = (typeof RESIDUAL_CATEGORIES)[number];

export type ResidualFinding = {
  category: ResidualCategory;
  label: string;
  value: string;
  index: number;
  severity: "high" | "medium";
  reason: string;
};

export type ResidualOptions = {
  /** Values deliberately kept in clear by the reviewer; never flag them. */
  ignoreValues?: Iterable<string>;
  /** Custom replacement labels (for example "Candidate A"). */
  ignoreLabels?: Iterable<string>;
  limit?: number;
};

export const RESIDUAL_LABELS: Record<ResidualCategory, string> = {
  email: "Email address",
  iban: "IBAN / account",
  handle: "Social handle",
  "titled-name": "Name after title",
  ip: "IP address",
  phone: "Phone-like number",
  "labeled-id": "Labeled identifier",
  "id-number": "ID-like number",
};

type Range = { start: number; end: number };

const DEFAULT_LIMIT = 30;

const TOKEN_RE = /\[\[[A-Z]+_\d+\]\]/g;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const IBAN_RE = /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g;
const HANDLE_RE = /(?<![\w@])@[A-Za-z][A-Za-z0-9_.]{2,}\b/g;
const TITLED_NAME_RE =
  /(?<![\p{L}])(?:Monsieur|Madame|Mademoiselle|Mme|Mlle|Mrs|Mr|Ms|Mx|Dr|Prof|Pr|Me)\.?\s+[A-Z\u00C0-\u00D6\u00D8-\u00DE][\p{L}'\u2019-]+(?:\s+(?:(?:d['\u2019]|El|Al|Ben|De|Du|Da|Van|Von|Le|La|Ech|Er|Es|Ould|Ait|Des|Del|Ibn|Abu|Abou)\s+)?[A-Z\u00C0-\u00D6\u00D8-\u00DE][\p{L}'\u2019-]+){0,3}/gu;
const IP_RE =
  /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;
const PHONE_RE = /(?<![A-Za-z0-9])(?:\+?\d[\d \t().-]{6,}\d)(?![A-Za-z0-9])/g;
const LABELED_ID_RE =
  /\b(?:SSN|NIR|CIN|ICE|RIB|IBAN|passeport|passport|permis|compte|account|t[\u00e9e]l[\u00e9e]phone|phone|mobile|email|e-?mail|adresse|address)\b\s*[:#=.-]?\s*([A-Za-z0-9@._+/-]{4,})/giu;
const ID_NUMBER_RE = /(?<!\d)(?:\d[ \t.-]?){7,}\d(?!\d)/g;

const DATE_LIKE_RE =
  /^(?:\d{4}[-/. ]\d{1,2}[-/. ]\d{1,2}|\d{1,2}[-/. ]\d{1,2}[-/. ]\d{2,4}|\d{4}\s*[-\u2013]\s*\d{4})$/;
const IBAN_SHAPE_RE = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function addLiteralRanges(text: string, value: string, ranges: Range[]) {
  const clean = value.trim();
  if (clean.length < 2) return;
  const re = new RegExp(escapeRegExp(clean.slice(0, 200)), "gi");
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    if (match[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    ranges.push({ start: match.index, end: match.index + match[0].length });
  }
}

function mergeRanges(ranges: Range[]): Range[] {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Range[] = [sorted[0]];
  for (const range of sorted.slice(1)) {
    const last = merged[merged.length - 1];
    if (range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

function buildIgnoredRanges(text: string, options: ResidualOptions): Range[] {
  const ranges: Range[] = [];
  TOKEN_RE.lastIndex = 0;
  let token: RegExpExecArray | null;
  while ((token = TOKEN_RE.exec(text))) {
    ranges.push({ start: token.index, end: token.index + token[0].length });
  }
  for (const value of options.ignoreValues ?? []) addLiteralRanges(text, value, ranges);
  for (const label of options.ignoreLabels ?? []) addLiteralRanges(text, label, ranges);
  return mergeRanges(ranges);
}

function overlapsRange(start: number, end: number, ranges: Range[]): boolean {
  for (const range of ranges) {
    if (range.start >= end) break;
    if (range.end > start) return true;
  }
  return false;
}

export function maskFindingValue(value: string): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= 4) return "\u2022".repeat(clean.length);
  const visible = clean.length >= 10 ? 3 : 2;
  const hidden = Math.min(8, Math.max(2, clean.length - visible * 2));
  return `${clean.slice(0, visible)}${"\u2022".repeat(hidden)}${clean.slice(-visible)}`;
}

export function scanResidualRisk(
  text: string,
  options: ResidualOptions = {},
): ResidualFinding[] {
  if (!text) return [];
  const limit = Math.max(1, Math.floor(options.limit ?? DEFAULT_LIMIT));
  const ignored = buildIgnoredRanges(text, options);
  const accepted: ResidualFinding[] = [];

  const accept = (
    category: ResidualCategory,
    value: string,
    start: number,
    end: number,
    severity: "high" | "medium",
    reason: string,
  ) => {
    if (accepted.length >= limit) return;
    const clean = value.trim();
    if (!clean) return;
    const adjustedStart = start + Math.max(0, value.indexOf(clean));
    const adjustedEnd = adjustedStart + clean.length;
    if (overlapsRange(adjustedStart, adjustedEnd, ignored)) return;
    if (
      accepted.some(
        (finding) =>
          adjustedStart < finding.index + finding.value.length &&
          adjustedEnd > finding.index,
      )
    ) {
      return;
    }
    accepted.push({
      category,
      label: RESIDUAL_LABELS[category],
      value: clean,
      index: adjustedStart,
      severity,
      reason,
    });
  };

  const scan = (
    re: RegExp,
    handler: (match: RegExpExecArray, value: string, start: number, end: number) => void,
    group = 0,
  ) => {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text))) {
      if (match[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      const value = match[group];
      if (!value) continue;
      const offset = group === 0 ? 0 : match[0].lastIndexOf(value);
      const start = match.index + Math.max(0, offset);
      handler(match, value, start, start + value.length);
    }
  };

  scan(EMAIL_RE, (_match, value, start, end) => {
    accept("email", value, start, end, "high", "Email address left in clear");
  });

  scan(IBAN_RE, (_match, value, start, end) => {
    const compact = value.replace(/\s/g, "").toUpperCase();
    if (!IBAN_SHAPE_RE.test(compact)) return;
    accept("iban", value, start, end, "high", "IBAN-like account number left in clear");
  });

  scan(HANDLE_RE, (_match, value, start, end) => {
    accept("handle", value, start, end, "medium", "Social or chat handle left in clear");
  });

  scan(TITLED_NAME_RE, (_match, value, start, end) => {
    accept("titled-name", value, start, end, "medium", "Name after a title was not masked");
  });

  scan(IP_RE, (_match, value, start, end) => {
    accept("ip", value, start, end, "medium", "IP address left in clear");
  });

  scan(PHONE_RE, (_match, value, start, end) => {
    const digits = value.replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 15) return;
    if (DATE_LIKE_RE.test(value.trim())) return;
    const international = value.trim().startsWith("+");
    const hasSeparator = /[\s().-]/.test(value);
    if (!international && !hasSeparator && digits.length < 10) return;
    const severity = international || digits.length >= 10 ? "high" : "medium";
    accept("phone", value, start, end, severity, "Phone-like digit sequence left in clear");
  });

  scan(
    LABELED_ID_RE,
    (_match, value, start, end) => {
      if (!/[\d@]/.test(value)) return;
      accept("labeled-id", value, start, end, "high", "Identifier follows a PII label");
    },
    1,
  );

  scan(ID_NUMBER_RE, (_match, value, start, end) => {
    const digits = value.replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 24) return;
    if (DATE_LIKE_RE.test(value.trim())) return;
    const severity = digits.length >= 11 ? "high" : "medium";
    accept("id-number", value, start, end, severity, "Long number left in clear — check if it is an ID or account");
  });

  return accepted.sort((a, b) => a.index - b.index);
}

/**
 * Convenience wrapper for the reviewed text: build the ignore lists from the
 * hit/decision model so deliberate keeps and custom labels are not re-flagged.
 */
export function scanReviewedOutput(
  text: string,
  hits: readonly Hit[],
  decisions: DecisionMap,
): ResidualFinding[] {
  const ignoreValues: string[] = [];
  const ignoreLabels: string[] = [];
  for (const hit of hits) {
    const decision = decisions[hit.token];
    if (decision?.redact === false) ignoreValues.push(hit.value);
    const replacement = decision?.replacement?.trim();
    if (replacement) ignoreLabels.push(replacement);
  }
  return scanResidualRisk(text, { ignoreValues, ignoreLabels });
}
