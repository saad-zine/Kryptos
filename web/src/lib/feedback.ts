// Local correction memory (the lightweight learn loop).
//
// When the user explicitly keeps a flagged value in clear, that value is
// remembered as a local suppression so future scans in this browser do not
// flag the same deterministic false positive again. The list never leaves the
// device and is capped like the token ledger.

import {
  isEntityKind,
  suppressionKey,
  type EntityKind,
  type Hit,
} from "./anonymize.ts";

export const MAX_SUPPRESSED_ENTRIES = 100;

export type SuppressedValue = {
  value: string;
  key: string;
  kind: EntityKind;
  at: number;
};

export function cleanSuppressedValue(value: string): string {
  let cleaned = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    cleaned += code < 32 || code === 127 ? " " : char;
  }
  return cleaned.trim().replace(/\s+/g, " ");
}

/**
 * Remember a value the reviewer chose to keep. Values shorter than two
 * characters are ignored so stray punctuation cannot be suppressed.
 */
export function addSuppressed(
  entries: readonly SuppressedValue[],
  value: string,
  kind: EntityKind,
  at: number = Date.now(),
  limit: number = MAX_SUPPRESSED_ENTRIES,
): SuppressedValue[] {
  const clean = cleanSuppressedValue(value);
  const key = suppressionKey(clean);
  if (key.length < 2) return [...entries];
  const rest = entries.filter((entry) => entry.key !== key);
  const cap = Math.max(1, Math.floor(limit));
  return [...rest, { value: clean, key, kind, at }].slice(-cap);
}

export function removeSuppressed(
  entries: readonly SuppressedValue[],
  value: string,
): SuppressedValue[] {
  const key = suppressionKey(value);
  if (!key) return [...entries];
  return entries.filter((entry) => entry.key !== key);
}

export function isSuppressed(
  value: string,
  entries: readonly SuppressedValue[],
): boolean {
  const key = suppressionKey(value);
  if (!key) return false;
  return entries.some((entry) => entry.key === key);
}

/** Plain list of values for `anonymize(text, prior, strict, ner, suppressed)`. */
export function suppressedValues(entries: readonly SuppressedValue[]): string[] {
  return entries.map((entry) => entry.value);
}

/** Sanitise rehydrated suppression entries: valid kinds, deduped, capped. */
export function sanitizeSuppressed(
  raw: unknown,
  limit: number = MAX_SUPPRESSED_ENTRIES,
): SuppressedValue[] {
  if (!Array.isArray(raw)) return [];
  const byKey = new Map<string, SuppressedValue>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as Partial<SuppressedValue>;
    if (typeof candidate.value !== "string") continue;
    if (typeof candidate.kind !== "string" || !isEntityKind(candidate.kind)) continue;
    const value = cleanSuppressedValue(candidate.value);
    const key = suppressionKey(value);
    if (key.length < 2) continue;
    const at =
      typeof candidate.at === "number" && Number.isFinite(candidate.at)
        ? candidate.at
        : Date.now();
    byKey.set(key, { value, key, kind: candidate.kind, at });
  }
  return [...byKey.values()].slice(-Math.max(1, Math.floor(limit)));
}

/**
 * Keep a hit in clear and remember it for future scans. Returns the next
 * suppression list (the store persists it; callers stay pure).
 */
export function rememberKeptHit(
  entries: readonly SuppressedValue[],
  hit: Pick<Hit, "value" | "kind">,
): SuppressedValue[] {
  return addSuppressed(entries, hit.value, hit.kind);
}
