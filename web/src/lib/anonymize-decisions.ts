// Human-in-the-loop decisions for the Anonymize workspace.
//
// Detection stays immutable; review choices live in a per-token map so the
// text preview, PDF/image renderer and history save all read the same model.
// A decision can keep a value in clear, rename its replacement label, or move
// it to another category without changing the stable token key.

import type { EntityKind, Hit } from "./anonymize.ts";
import type { DocumentEntity } from "./document-model.ts";
import { generateUniqueFake } from "./faker.ts";

export type EntityDecision = {
  /** false keeps the original value in clear. */
  redact: boolean;
  /** Custom label inserted/drawn instead of the default token. */
  replacement?: string;
  /** Reclassifies the entity without changing its stable token key. */
  kind?: EntityKind;
  /** True when `replacement` was generated for `kind`, not typed by the reviewer. */
  autoReplacement?: boolean;
};

export const CATEGORY_LABELS: Record<EntityKind, string> = {
  PERSON: "Names",
  ORG: "Organizations",
  EMAIL: "Emails",
  PHONE: "Phones",
  ADDRESS: "Addresses",
  ID: "IDs",
  SSN: "SSN",
  BANK: "Bank accounts",
  IBAN: "IBANs",
  CARD: "Cards",
  MONEY: "Amounts",
  DATE: "Dates",
  IP: "IPs",
};

export type DecisionMap = Record<string, EntityDecision>;

export function decisionFor(decisions: DecisionMap, token: string): EntityDecision {
  return decisions[token] ?? { redact: true };
}

export function isRedacted(decisions: DecisionMap, token: string): boolean {
  return decisions[token]?.redact !== false;
}

export function effectiveKind(
  kind: EntityKind,
  decisions: DecisionMap,
  token: string,
): EntityKind {
  return decisions[token]?.kind ?? kind;
}

export function replacementFor(
  hit: Pick<Hit, "token">,
  decision?: EntityDecision,
): string {
  const custom = decision?.replacement?.trim();
  return custom ? custom : hit.token;
}

/** Next unused `[[KIND_n]]` token for a category (legacy placeholder mode). */
export function defaultTokenForKind(kind: EntityKind, used: Iterable<string>): string {
  const taken = new Set(used);
  let n = 1;
  while (taken.has(`[[${kind}_${n}]]`)) n += 1;
  return `[[${kind}_${n}]]`;
}

/** Next unused realistic fake for a reclassified entity. */
export function defaultReplacementForKind(
  kind: EntityKind,
  value: string,
  used: Iterable<string>,
): string {
  return generateUniqueFake(kind, value, new Set(used));
}

export function disabledTokens(decisions: DecisionMap): string[] {
  return Object.entries(decisions)
    .filter(([, decision]) => decision.redact === false)
    .map(([token]) => token);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tokenPattern(tokens: string[]): RegExp | null {
  const unique = [...new Set(tokens)].filter(Boolean);
  if (unique.length === 0) return null;
  const sorted = unique.sort((a, b) => b.length - a.length);
  return new RegExp(sorted.map(escapeRegExp).join("|"), "g");
}

/**
 * Apply review decisions to masked text (which still contains tokens). Kept
 * values are restored; redacted values become their custom label or token.
 */
export function applyDecisionsToText(
  text: string,
  hits: Hit[],
  decisions: DecisionMap,
): string {
  const byToken = new Map(hits.map((hit) => [hit.token, hit]));
  const pattern = tokenPattern([...byToken.keys()]);
  if (!pattern) return text;
  return text.replace(pattern, (match) => {
    const hit = byToken.get(match);
    if (!hit) return match;
    const decision = decisionFor(decisions, hit.token);
    if (decision.redact === false) return hit.value;
    return replacementFor(hit, decision);
  });
}

export type PreviewSegment = { text: string; hit?: Hit; redacted?: boolean };

/**
 * Split masked text into plain runs and entity runs for the live preview.
 * Replacements are produced directly from token matches, so custom labels can
 * never be re-scanned as tokens.
 */
export function previewSegments(
  maskedText: string,
  hits: Hit[],
  decisions: DecisionMap,
  showOriginal: boolean,
): PreviewSegment[] {
  const byToken = new Map(hits.map((hit) => [hit.token, hit]));
  const pattern = tokenPattern([...byToken.keys()]);
  if (!pattern) return maskedText ? [{ text: maskedText }] : [];
  const out: PreviewSegment[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(maskedText))) {
    if (match.index > cursor) out.push({ text: maskedText.slice(cursor, match.index) });
    const hit = byToken.get(match[0]);
    if (!hit) {
      out.push({ text: match[0] });
    } else {
      const decision = decisionFor(decisions, hit.token);
      const redacted = decision.redact !== false;
      if (showOriginal || !redacted) {
        out.push({ text: hit.value, hit, redacted });
      } else {
        out.push({ text: replacementFor(hit, decision), hit, redacted: true });
      }
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < maskedText.length) out.push({ text: maskedText.slice(cursor) });
  return out;
}

/**
 * Produce renderer/history entities with review choices baked in. The token
 * stays the stable key; `replacement` carries a custom label for the renderer.
 */
export function applyDecisionsToEntities(
  entities: DocumentEntity[],
  decisions: DecisionMap,
): DocumentEntity[] {
  return entities.map((entity) => {
    const decision = decisionFor(decisions, entity.token);
    const replacement = decision.replacement?.trim();
    return {
      ...entity,
      kind: decision.kind ?? entity.kind,
      replacement: replacement ? replacement : undefined,
      occurrences: entity.occurrences.map((occurrence) => ({
        ...occurrence,
        enabled: occurrence.enabled && decision.redact !== false,
      })),
    };
  });
}

/** Bulk keep/redact toggle for every entity currently in a category. */
export function setCategoryDecision(
  decisions: DecisionMap,
  entities: { token: string; kind: EntityKind }[],
  kind: EntityKind,
  redact: boolean,
): DecisionMap {
  const next = { ...decisions };
  for (const entity of entities) {
    if (effectiveKind(entity.kind, decisions, entity.token) !== kind) continue;
    next[entity.token] = { ...decisionFor(decisions, entity.token), redact };
  }
  return next;
}
