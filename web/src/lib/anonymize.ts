export const ENTITY_KINDS = [
  "PERSON",
  "ORG",
  "EMAIL",
  "PHONE",
  "SSN",
  "ID",
  "BANK",
  "CARD",
  "IP",
  "IBAN",
  "MONEY",
  "DATE",
  "ADDRESS",
] as const;

export type EntityKind = (typeof ENTITY_KINDS)[number];

export function isEntityKind(value: string): value is EntityKind {
  return (ENTITY_KINDS as readonly string[]).includes(value);
}

// Models sometimes return a close synonym instead of our canonical kind.
// Map those to the token kinds the UI, ledger and tests understand.
const KIND_ALIASES: Record<string, EntityKind> = {
  NAME: "PERSON",
  FULLNAME: "PERSON",
  FULL_NAME: "PERSON",
  PERSON_NAME: "PERSON",
  ORGANISATION: "ORG",
  ORGANIZATION_NAME: "ORG",
  COMPANY: "ORG",
  EMAIL_ADDRESS: "EMAIL",
  PHONE_NUMBER: "PHONE",
  TELEPHONE: "PHONE",
  MOBILE: "PHONE",
  AMOUNT: "MONEY",
  MONETARY: "MONEY",
  MONETARY_AMOUNT: "MONEY",
  MONEY_AMOUNT: "MONEY",
  CURRENCY: "MONEY",
  CURRENCY_AMOUNT: "MONEY",
  BANKACCOUNT: "BANK",
  BANK_ACCOUNT: "BANK",
  ACCOUNT_NUMBER: "BANK",
  CREDITCARD: "CARD",
  CREDIT_CARD: "CARD",
  CARD_NUMBER: "CARD",
  IPADDRESS: "IP",
  IP_ADDRESS: "IP",
  ID_NUMBER: "ID",
  NATIONAL_ID: "ID",
  PASSPORT: "ID",
  PASSPORT_NUMBER: "ID",
  DATE_OF_BIRTH: "DATE",
  BIRTH_DATE: "DATE",
  DOB: "DATE",
  STREET_ADDRESS: "ADDRESS",
  ADRESS: "ADDRESS",
  SOCIAL_SECURITY_NUMBER: "SSN",
};

export function normalizeEntityKind(value: string): EntityKind | null {
  const key = value.trim().toUpperCase().replace(/[\s-]+/g, "_");
  if (isEntityKind(key)) return key;
  return KIND_ALIASES[key] ?? null;
}

export type HitSource = "model" | "regex" | "groq";

export type Hit = {
  token: string;
  value: string;
  kind: EntityKind;
  /** Model confidence when the span came from the fine-tuned model or Groq. */
  score?: number;
  /** Which detector produced the span. */
  source?: HitSource;
};

/** A span produced outside this module (the fine-tuned model service or Groq). */
export type NerSpan = {
  start: number;
  end: number;
  kind: EntityKind;
  score?: number;
  source?: HitSource;
};

type Span = {
  start: number;
  end: number;
  value: string;
  kind: EntityKind;
  score?: number;
  source?: HitSource;
};

// Monetary amounts with a currency marker (symbol, code, name or Arabic name).
// Requiring the currency keeps plain counts, dates, phones and account numbers
// in clear. Supports US$-style prefixes, spaces/NBSP/narrow-NBSP grouping,
// Western and Arabic separators, and Arabic-Indic digits.
const MONEY_DIGITS = "0-9\\u0660-\\u0669\\u06F0-\\u06F9";
const MONEY_LETTERS = "A-Za-z\\u00C0-\\u024F\\u0621-\\u064A";
const MONEY_SPACE = "[ \\u00A0\\u202F]";
const MONEY_GROUPING = "[ \\u00A0\\u202F\\u066C.,]";
const MONEY_DECIMAL = "[.,\\u066B]";
const MONEY_SYMBOLS = "[$€£¥₹₽₺₦₩₪₫฿₱﷼]";
const MONEY_PREFIXED_DOLLAR = "(?:US|CA|AU|NZ|HK|NT|SG|S|C|A|R|MX|BR)\\$";
const MONEY_CODES =
  "(?:MAD|DHS?|USD|EUR|GBP|CHF|CAD|AUD|JPY|CNY|AED|SAR|QAR|KWD|TND|DZD|EGP|JOD|ILS|TRY|RUB|INR|BRL|MXN|ZAR|NGN|XOF|XAF|درهم|دراهم|ريال|دينار|دولار|يورو|جنيه|د\\.م\\.?|DIRHAMS?|EUROS?|(?:US\\s+)?DOLLARS?|RIYALS?|DINARS?|YUAN|YEN|FRANCS?|PESOS?|RUBLES?|RUPEES?|CENTIMES?)";
const MONEY_CURRENCY = `(?:${MONEY_PREFIXED_DOLLAR}|${MONEY_SYMBOLS}|${MONEY_CODES}(?![${MONEY_LETTERS}]))`;
const MONEY_NUMBER = `(?:[${MONEY_DIGITS}]{1,3}(?:${MONEY_GROUPING}[${MONEY_DIGITS}]{2,3})+(?:${MONEY_DECIMAL}[${MONEY_DIGITS}]{1,2})?|[${MONEY_DIGITS}]+(?:${MONEY_DECIMAL}[${MONEY_DIGITS}]{1,2})?)`;
const MONEY_RE = new RegExp(
  `(?:(?<![${MONEY_LETTERS}])${MONEY_PREFIXED_DOLLAR}${MONEY_SPACE}*${MONEY_NUMBER}` +
    `|${MONEY_SYMBOLS}${MONEY_SPACE}*${MONEY_NUMBER}` +
    `|(?<![${MONEY_LETTERS}])${MONEY_CODES}(?![${MONEY_LETTERS}])${MONEY_SPACE}*${MONEY_NUMBER}` +
    `|(?<![${MONEY_DIGITS}.,\\u066B\\u066C])${MONEY_NUMBER}${MONEY_SPACE}*${MONEY_CURRENCY})`,
  "gi",
);

const RULES: { kind: EntityKind; re: RegExp }[] = [
  { kind: "EMAIL", re: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi },
  { kind: "IBAN", re: /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g },
  { kind: "MONEY", re: MONEY_RE },
  { kind: "SSN", re: /\b\d{3}-\d{2}-\d{4}\b/g },
  { kind: "CARD", re: /\b(?:\d{4}[ -]?){3}\d{3,4}\b/g },
  // Match phone shapes before loose dotted-shape rules; a dotted Moroccan
  // mobile such as 06.12.34.56.78 looks like an IPv4 address.
  { kind: "PHONE", re: /(?:\+\d{1,3}[\s.-])?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}\b/g },
  {
    kind: "PHONE",
    re: /(?<![\w+])(?:(?:\+212|00212|0)[\s.-]?[2567](?:[\s.-]?\d{2}){4}|(?:\+33|0033)[\s.-]?[1-9](?:[\s.-]?\d{2}){4}|0[1-9](?:[\s.-]?\d{2}){4})\b/g,
  },
  { kind: "IP", re: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g },
  { kind: "DATE", re: /\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}[/.]\d{1,2}[/.]\d{2,4})\b/g },
  {
    kind: "ADDRESS",
    re: /\b\d{1,5}\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,3}\s+(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Way|Court|Ct)\b/g,
  },
  {
    kind: "PERSON",
    re: /\b(?:Mr|Mrs|Ms|Mx|Dr|Prof)\.?\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2}\b/g,
  },
];

const NAME = /\b[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,}){1,2}\b/g;

const ORG_SUFFIX =
  /\b[A-Z][A-Za-z&]{1,}(?:\s+[A-Z][A-Za-z&]{1,}){0,3}\s+(?:Inc|LLC|Ltd|GmbH|Clinic|Hospital|Bank|University|Labs|Studio)\b/g;

const STOP = new Set([
  "The",
  "This",
  "That",
  "Please",
  "Thanks",
  "Thank",
  "Hello",
  "Dear",
  "From",
  "With",
  "Your",
  "Email",
  "Call",
  "Meet",
  "Send",
  "Ask",
  "Tell",
  "Contact",
  "Reach",
  "About",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
]);

function overlaps(spans: Span[], start: number, end: number) {
  return spans.some((s) => start < s.end && end > s.start);
}

/** Ranges of `span` that do not overlap any blocker, trimmed of outer spaces. */
function subtractSpan(text: string, span: Span, blockers: Span[]): Span[] {
  let ranges = [{ start: span.start, end: span.end }];
  for (const blocker of blockers) {
    if (!overlaps([span], blocker.start, blocker.end)) continue;
    const next: { start: number; end: number }[] = [];
    for (const range of ranges) {
      if (blocker.end <= range.start || blocker.start >= range.end) {
        next.push(range);
        continue;
      }
      if (range.start < blocker.start) next.push({ start: range.start, end: blocker.start });
      if (blocker.end < range.end) next.push({ start: blocker.end, end: range.end });
    }
    ranges = next;
  }
  const pieces: Span[] = [];
  for (const range of ranges) {
    let { start, end } = range;
    while (start < end && /\s/.test(text[start])) start += 1;
    while (end > start && /\s/.test(text[end - 1])) end -= 1;
    if (start >= end) continue;
    pieces.push({ ...span, start, end, value: text.slice(start, end) });
  }
  return pieces;
}

function collect(text: string, re: RegExp, kind: EntityKind, spans: Span[]) {
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const value = m[0];
    if (!value.trim()) continue;
    if (overlaps(spans, m.index, m.index + value.length)) continue;
    spans.push({ start: m.index, end: m.index + value.length, value, kind, source: "regex" });
  }
}

export function anonymize(
  text: string,
  prior: Hit[] = [],
  strict = false,
  ner: NerSpan[] = [],
): { text: string; hits: Hit[] } {
  // Model spans first, longest-first so a full address beats a stray number
  // inside it.
  const modelSpans: Span[] = [];
  for (const span of [...ner].sort(
    (a, b) => a.start - b.start || b.end - b.start - (a.end - a.start),
  )) {
    if (span.start < 0 || span.end <= span.start || span.end > text.length) continue;
    const value = text.slice(span.start, span.end);
    if (!value.trim()) continue;
    if (overlaps(modelSpans, span.start, span.end)) continue;
    modelSpans.push({
      start: span.start,
      end: span.end,
      value,
      kind: span.kind,
      score: span.score,
      source: span.source ?? "model",
    });
  }

  // Deterministic patterns for identifiers that have a fixed shape.
  const regexSpans: Span[] = [];
  for (const rule of RULES) collect(text, rule.re, rule.kind, regexSpans);
  collect(text, ORG_SUFFIX, "ORG", regexSpans);

  NAME.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NAME.exec(text))) {
    const value = m[0];
    const first = value.split(/\s+/)[0] ?? "";
    if (STOP.has(first)) {
      NAME.lastIndex = m.index + first.length;
      continue;
    }
    if (overlaps(regexSpans, m.index, m.index + value.length)) continue;
    const kind: EntityKind = /(?:Clinic|Hospital|Bank|University|Labs|Studio)$/.test(value)
      ? "ORG"
      : "PERSON";
    regexSpans.push({ start: m.index, end: m.index + value.length, value, kind, source: "regex" });
  }

  // Without a model, strict mode also masks capitalised single words; with one,
  // that pass would only add noise (it flags any "Card", "Internal", ...).
  if (strict && ner.length === 0) {
    const one = /\b[A-Z][a-z]{3,}\b/g;
    let hit: RegExpExecArray | null;
    while ((hit = one.exec(text))) {
      const value = hit[0];
      if (STOP.has(value)) continue;
      if (overlaps(regexSpans, hit.index, hit.index + value.length)) continue;
      regexSpans.push({ start: hit.index, end: hit.index + value.length, value, kind: "PERSON", source: "regex" });
    }
  }

  // Precedence: fixed-shape identifiers (SSN, card, IBAN, email, phone, IP,
  // date) and the model come before loose regex guesses (names, orgs). Within
  // those two, the longest span wins: a card pattern that matches only the
  // middle digits of a bank account must not shadow the model's full account
  // span, which would leave the surrounding digits in clear. Money is the
  // exception: a model span that cuts through an amount must not hide only
  // half of it, so trim model spans around the money rules before resolving.
  const STRUCTURED = new Set<EntityKind>([
    "EMAIL",
    "PHONE",
    "SSN",
    "CARD",
    "IP",
    "IBAN",
    "MONEY",
    "DATE",
  ]);
  const moneySpans = regexSpans.filter((s) => s.kind === "MONEY");
  const trimmedModelSpans = modelSpans.flatMap((span) =>
    moneySpans.some((m) => span.start < m.end && span.end > m.start)
      ? subtractSpan(text, span, moneySpans)
      : [span],
  );
  const spans: Span[] = [];
  const merge = (span: Span) => {
    if (!overlaps(spans, span.start, span.end)) spans.push(span);
  };
  const primary = [
    ...regexSpans.filter((s) => STRUCTURED.has(s.kind)),
    ...trimmedModelSpans,
  ].sort((a, b) => b.end - b.start - (a.end - a.start));
  for (const span of primary) merge(span);
  for (const span of regexSpans.filter((s) => !STRUCTURED.has(s.kind))) merge(span);

  spans.sort((a, b) => a.start - b.start || b.end - a.end);

  const byValue = new Map<string, Hit>();
  const counts: Partial<Record<EntityKind, number>> = {};
  const usedTokens = new Set<string>();
  for (const h of prior) {
    const key = `${h.kind}:${h.value}`;
    const tokenSeen = usedTokens.has(h.token);
    usedTokens.add(h.token);
    const n = Number(h.token.match(/_(\d+)\]\]$/)?.[1] ?? 0);
    counts[h.kind] = Math.max(counts[h.kind] ?? 0, n);
    // A corrupted/old ledger entry can share a token with another value.
    // Keep the first owner so a new value never reuses that token.
    if (!tokenSeen) byValue.set(key, h);
  }

  const hits: Hit[] = [];
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    const key = `${span.kind}:${span.value}`;
    let hit = byValue.get(key);
    if (!hit) {
      let n = (counts[span.kind] ?? 0) + 1;
      let token = `[[${span.kind}_${n}]]`;
      while (usedTokens.has(token)) {
        n += 1;
        token = `[[${span.kind}_${n}]]`;
      }
      counts[span.kind] = n;
      usedTokens.add(token);
      hit = {
        kind: span.kind,
        value: span.value,
        token,
        score: span.score,
        source: span.source,
      };
      byValue.set(key, hit);
    }
    hits.push(hit);
    out += text.slice(cursor, span.start) + hit.token;
    cursor = span.end;
  }
  out += text.slice(cursor);

  const unique: Hit[] = [];
  const seen = new Set<string>();
  for (const h of [...prior, ...hits]) {
    const k = h.token;
    if (seen.has(k)) continue;
    seen.add(k);
    unique.push(h);
  }
  return { text: out, hits: unique };
}

export function restore(text: string, hits: Hit[]) {
  let out = text;
  const ordered = [...hits].sort((a, b) => b.token.length - a.token.length);
  for (const h of ordered) out = out.split(h.token).join(h.value);
  return out;
}

/**
 * Rebuild the outgoing copy after the user toggles replacements in the
 * preview. Tokens in `disabled` are swapped back to their original values;
 * everything else stays masked.
 */
export function applySelection(text: string, hits: Hit[], disabled: string[]) {
  if (disabled.length === 0) return text;
  const off = new Set(disabled);
  let out = text;
  const ordered = [...hits].sort((a, b) => b.token.length - a.token.length);
  for (const hit of ordered) {
    if (!off.has(hit.token)) continue;
    out = out.split(hit.token).join(hit.value);
  }
  return out;
}

export type Segment = { text: string; hit?: Hit };

/**
 * Split text into runs, marking the ones that are a replacement (either a
 * token or a restored original) so the UI can colour them green.
 */
export function segments(text: string, hits: Hit[], mode: "tokens" | "values"): Segment[] {
  const needles = hits
    .filter((h) => (mode === "tokens" ? h.token : h.value))
    .map((h) => ({ needle: mode === "tokens" ? h.token : h.value, hit: h }))
    .sort((a, b) => b.needle.length - a.needle.length);
  if (needles.length === 0) return [{ text }];

  const out: Segment[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const found = needles.find((n) => text.startsWith(n.needle, cursor));
    if (found) {
      out.push({ text: found.needle, hit: found.hit });
      cursor += found.needle.length;
      continue;
    }
    let next = cursor + 1;
    while (next < text.length && !needles.some((n) => text.startsWith(n.needle, next))) next++;
    out.push({ text: text.slice(cursor, next) });
    cursor = next;
  }
  return out;
}

/** Terms to highlight green inside a reply: protected tokens or their values. */
export function highlightTerms(text: string, hits: Hit[], mode: "tokens" | "values"): string[] {
  return segments(text, hits, mode)
    .filter((s) => s.hit)
    .map((s) => s.text);
}

export const SAMPLE = `Please review the intake for Elena Voss at Northwind Clinic.

She can be reached at elena.voss@northwind.clinic or +1 415 555 0148.
SSN on the form is 219-09-4412. Card used for the deposit: 4242 4242 4242 4242.
Appointment is 2026-03-14 at 88 Harbor Street, Oakland.
Internal note from Dr. Marcus Hale: patient lives near the clinic IP 10.4.12.88 was logged from the kiosk.`;
