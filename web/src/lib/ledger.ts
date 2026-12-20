// Token ledger retention and deduplication.
//
// The ledger is what lets tokens in a reply be restored to their originals
// after the provider answers, and keeps tokens stable across passes. It is
// persisted in localStorage, so it must stay small and never let two values
// own the same token.

import type { Hit } from "./anonymize.ts";

/** Maximum number of distinct values kept in the local ledger. */
export const MAX_LEDGER_ENTRIES = 200;

function keyOf(hit: Hit): string {
  return `${hit.kind}:${hit.value}`;
}

/**
 * Add incoming hits to the ledger. Existing values keep their position and
 * token; new values append. Incoming hits that try to reuse a token owned by
 * another value, or change the token of an existing value, are dropped. Only
 * the newest `limit` entries are retained.
 */
export function mergeLedger(
  existing: Hit[],
  incoming: Hit[],
  limit: number = MAX_LEDGER_ENTRIES,
): Hit[] {
  const cap = Math.max(0, Math.floor(limit));
  const byValue = new Map(existing.map((hit) => [keyOf(hit), hit]));
  const byToken = new Map(existing.map((hit) => [hit.token, hit]));
  for (const hit of incoming) {
    if (!hit.token || !hit.value) continue;
    const owner = byToken.get(hit.token);
    if (owner && keyOf(owner) !== keyOf(hit)) continue;
    const known = byValue.get(keyOf(hit));
    if (known) {
      // The value already has a stable token; keep it.
      if (known.token !== hit.token) continue;
      byValue.set(keyOf(hit), hit);
      byToken.set(hit.token, hit);
      continue;
    }
    byValue.set(keyOf(hit), hit);
    byToken.set(hit.token, hit);
  }
  return [...byValue.values()].slice(-cap);
}

/** Sanitise a rehydrated ledger: keep well-formed entries, dedupe by token, cap. */
export function dedupeLedger(
  entries: unknown,
  limit: number = MAX_LEDGER_ENTRIES,
): Hit[] {
  if (!Array.isArray(entries)) return [];
  const cap = Math.max(0, Math.floor(limit));
  const seenTokens = new Set<string>();
  const seenValues = new Set<string>();
  const out: Hit[] = [];
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const hit = raw as Partial<Hit>;
    if (typeof hit.token !== "string" || !hit.token) continue;
    if (typeof hit.value !== "string" || !hit.value) continue;
    if (typeof hit.kind !== "string" || !hit.kind) continue;
    const key = `${hit.kind}:${hit.value}`;
    if (seenTokens.has(hit.token) || seenValues.has(key)) continue;
    seenTokens.add(hit.token);
    seenValues.add(key);
    out.push(hit as Hit);
  }
  return out.slice(-cap);
}
