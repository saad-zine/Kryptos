// Custom glossary terms (names, aliases, codenames) that the user wants to
// always mask. Terms live only in the local vault and are matched before the
// model, so a known client name never depends on model recall.

import {
  isEntityKind,
  type EntityKind,
  type NerSpan,
} from "./anonymize.ts";

export const MAX_GLOSSARY_ENTRIES = 100;
export const MAX_GLOSSARY_TERM_LENGTH = 120;
export const GLOSSARY_MIN_LENGTH = 2;

export type GlossaryEntry = {
  id: string;
  term: string;
  kind: EntityKind;
  caseSensitive?: boolean;
};

export function normalizeGlossaryTerm(value: string): string {
  let cleaned = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    cleaned += code < 32 || code === 127 ? " " : char;
  }
  return cleaned.trim().replace(/\s+/g, " ").slice(0, MAX_GLOSSARY_TERM_LENGTH);
}

function entryId(term: string): string {
  return `g:${term.toLowerCase()}`;
}

function clampLimit(limit: number): number {
  return Math.max(1, Math.floor(limit));
}

/** Add or update a term; existing entries keep their position and id. */
export function addGlossaryEntry(
  entries: readonly GlossaryEntry[],
  term: string,
  kind: EntityKind,
  options: { caseSensitive?: boolean } = {},
  limit: number = MAX_GLOSSARY_ENTRIES,
): GlossaryEntry[] {
  const clean = normalizeGlossaryTerm(term);
  if (clean.length < GLOSSARY_MIN_LENGTH) return [...entries];
  const key = clean.toLowerCase();
  const existing = entries.find((entry) => entry.term.toLowerCase() === key);
  const next: GlossaryEntry = {
    id: existing?.id ?? entryId(clean),
    term: existing ? existing.term : clean,
    kind,
    ...(options.caseSensitive ? { caseSensitive: true } : {}),
  };
  const rest = entries.filter((entry) => entry.term.toLowerCase() !== key);
  return [...rest, next].slice(-clampLimit(limit));
}

export function removeGlossaryEntry(
  entries: readonly GlossaryEntry[],
  id: string,
): GlossaryEntry[] {
  return entries.filter((entry) => entry.id !== id);
}

/** Sanitise rehydrated glossary entries: valid kinds, no duplicates, capped. */
export function sanitizeGlossary(
  raw: unknown,
  limit: number = MAX_GLOSSARY_ENTRIES,
): GlossaryEntry[] {
  if (!Array.isArray(raw)) return [];
  const byKey = new Map<string, GlossaryEntry>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as Partial<GlossaryEntry>;
    if (typeof candidate.term !== "string") continue;
    if (typeof candidate.kind !== "string" || !isEntityKind(candidate.kind)) continue;
    const term = normalizeGlossaryTerm(candidate.term);
    if (term.length < GLOSSARY_MIN_LENGTH) continue;
    const key = term.toLowerCase();
    const existing = byKey.get(key);
    byKey.set(key, {
      id: existing?.id ?? entryId(term),
      term: existing ? existing.term : term,
      kind: candidate.kind,
      ...(candidate.caseSensitive === true ? { caseSensitive: true } : {}),
    });
  }
  return [...byKey.values()].slice(-clampLimit(limit));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function termPattern(entry: GlossaryEntry): RegExp | null {
  const term = normalizeGlossaryTerm(entry.term);
  if (term.length < GLOSSARY_MIN_LENGTH) return null;
  const body = term
    .split(/\s+/)
    .map((part) => escapeRegExp(part))
    .join("\\s+");
  const start = /^[\p{L}\p{N}]/u.test(term) ? "(?<![\\p{L}\\p{N}_])" : "";
  const end = /[\p{L}\p{N}]$/u.test(term) ? "(?![\\p{L}\\p{N}_])" : "";
  try {
    return new RegExp(`${start}${body}${end}`, entry.caseSensitive ? "gu" : "giu");
  } catch {
    return null;
  }
}

/**
 * Match glossary terms in `text`. Longer spans win over shorter overlapping
 * ones, and every span is tagged with the `glossary` source so the review UI
 * and audit report can tell custom rules apart from model detections.
 */
export function glossarySpans(
  text: string,
  entries: readonly GlossaryEntry[],
): NerSpan[] {
  if (!text || entries.length === 0) return [];
  const matches: { start: number; end: number; kind: EntityKind }[] = [];
  for (const entry of entries) {
    const re = termPattern(entry);
    if (!re) continue;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text))) {
      if (match[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      matches.push({
        start: match.index,
        end: match.index + match[0].length,
        kind: entry.kind,
      });
    }
  }
  if (matches.length === 0) return [];
  matches.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
  const spans: NerSpan[] = [];
  for (const match of matches) {
    const previous = spans[spans.length - 1];
    if (previous && match.start < previous.end) continue;
    spans.push({
      start: match.start,
      end: match.end,
      kind: match.kind,
      score: 1,
      source: "glossary",
    });
  }
  return spans;
}
