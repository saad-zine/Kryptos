// Checks a model reply for placeholder-token handling.
//
// The model never sees real values, only tokens like [[PERSON_1]]. A reply can
// therefore contain:
//   - known tokens: placeholders we actually sent (safe, substituted locally)
//   - invented tokens: placeholder-looking strings the model made up (a sign it
//     hallucinated an entity rather than using ours)
//   - none: the model answered without referencing private entities
//
// Reporting this makes the anonymization layer auditable instead of a black box.

import type { Hit } from "@/lib/anonymize";

export type LeakReport = {
  /** Tokens we sent that the reply mentions. */
  known: Hit[];
  /** Placeholder-shaped strings the reply invented. */
  invented: string[];
};

const TOKEN_RE = /\[\[[A-Z]{2,}_\d+\]\]/g;

export function scanReply(raw: string, hits: Hit[]): LeakReport {
  const byToken = new Map(hits.map((h) => [h.token, h]));
  const known = new Map<string, Hit>();
  const invented = new Set<string>();
  for (const match of raw.matchAll(TOKEN_RE)) {
    const token = match[0];
    const hit = byToken.get(token);
    if (hit) known.set(token, hit);
    else invented.add(token);
  }
  return { known: [...known.values()], invented: [...invented] };
}

/** Short human summary used in the chat UI. */
export function describeLeaks(report: LeakReport): string {
  const parts: string[] = [];
  if (report.known.length > 0) {
    parts.push(`${report.known.length} protected ${report.known.length === 1 ? "entity" : "entities"}`);
  }
  if (report.invented.length > 0) {
    parts.push(`${report.invented.length} invented token${report.invented.length === 1 ? "" : "s"}`);
  }
  return parts.length ? parts.join(" · ") : "no private entities referenced";
}
