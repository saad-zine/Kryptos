export type EntityKind =
  | "PERSON"
  | "ORG"
  | "EMAIL"
  | "PHONE"
  | "SSN"
  | "CARD"
  | "IP"
  | "IBAN"
  | "DATE"
  | "ADDRESS"
  | "ZIP"
  | "ICE"
  | "CIN"
  | "RIB"
  | "SIREN"
  | "SIRET"
  | "NIR";

export type Hit = {
  token: string;
  value: string;
  kind: EntityKind;
};

type Span = { start: number; end: number; value: string; kind: EntityKind };

type Rule = {
  kind: EntityKind;
  re: RegExp;
  group?: number;
  validate?: (value: string) => boolean;
};

// ------------------------------------------------------------
// Checksum helpers (ported from the Python detectors so OCR
// output is checked locally in the browser, with no network).
// ------------------------------------------------------------

function mod97(value: string): number {
  let remainder = 0;
  for (const ch of value) {
    const upper = ch.toUpperCase();
    let part: string;
    if (upper >= "A" && upper <= "Z") {
      part = String(upper.charCodeAt(0) - 55); // A=10, B=11, … Z=35
    } else if (upper >= "0" && upper <= "9") {
      part = upper;
    } else {
      continue;
    }
    for (const digit of part) {
      remainder = (remainder * 10 + Number(digit)) % 97;
    }
  }
  return remainder;
}

function ibanValid(value: string): boolean {
  const clean = value.replace(/[\s-]/g, "").toUpperCase();
  if (clean.length < 15 || clean.length > 34) return false;
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(clean)) return false;
  return mod97(clean.slice(4) + clean.slice(0, 4)) === 1;
}

function luhnValid(value: string): boolean {
  const digits = [...value].filter((c) => c >= "0" && c <= "9").map(Number);
  if (digits.length < 2) return false;
  let total = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let digit = digits[digits.length - 1 - i];
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    total += digit;
  }
  return total % 10 === 0;
}

function iceValid(value: string): boolean {
  const digits = value.replace(/\D/g, "");
  return digits.length === 15 && mod97(digits) === 0;
}

function ribValid(value: string): boolean {
  const digits = value.replace(/\D/g, "");
  if (digits.length !== 24) return false;
  const expected = 97 - ((mod97(digits.slice(0, 22)) * 100) % 97);
  return expected === Number(digits.slice(22));
}

function nirValid(value: string): boolean {
  let clean = value.replace(/\s/g, "").toUpperCase();
  if (clean.length !== 15 && clean.length !== 16) return false;
  if (clean[0] !== "1" && clean[0] !== "2") return false;

  const dept = clean.slice(5, 7);
  if (dept === "2A") {
    clean = clean.slice(0, 5) + "19" + clean.slice(7);
  } else if (dept === "2B") {
    clean = clean.slice(0, 5) + "18" + clean.slice(7);
  } else if (dept === "97" && clean.length === 16) {
    clean = clean.slice(0, 5) + "97" + clean.slice(8);
  }

  const first13 = clean.slice(0, 13);
  if (!/^\d{13}$/.test(first13)) return false;
  const key = 97 - mod97(first13);
  const given = Number(clean.slice(13, 15));
  return key === given;
}

// ------------------------------------------------------------
// Browser-side detectors
// ------------------------------------------------------------

const STREET_PARTICLE = "(?:de|du|des|la|le|les|el|al)";
const STREET_NAME =
  `(?:(?:${STREET_PARTICLE})\\s+)*[A-ZÀ-ÖØ-Þ][\\p{L}'’-]+` +
  `(?:\\s+(?:(?:${STREET_PARTICLE})\\s+)*[A-ZÀ-ÖØ-Þ][\\p{L}'’-]+){0,4}`;

// Street lines such as "12 rue Hassan II", "45 avenue Mohammed V",
// "12 rue de la Paix" or "3 square de la République".
const STREET_ADDRESS_RE = new RegExp(
  `\\b(\\d{1,4}\\s+(?:[Rr]ue|[Aa]venue|[Aa]v\\.?|[Bb]d|[Bb]oulevard|[Pp]lace|[Cc]hemin|` +
    `[Rr]oute|[Ii]mpasse|[Aa]ll[ée]e|[Ss]quare)\\s+${STREET_NAME})`,
  "gu",
);

// Neighbourhoods such as "quartier Al Qods" or "hay Salam".
const NEIGHBORHOOD_RE =
  /(?:\b(?:[Qq]uartier|[Hh]ay)\s+)([A-ZÀ-ÖØ-Þ][\p{L}'’-]+(?:\s+[A-ZÀ-ÖØ-Þ][\p{L}'’-]+){0,3})/gu;

// Legal entities such as "Atlas Conseil SARL".
const ORGANIZATION_RE =
  /(?<![\p{L}])([A-ZÀ-ÖØ-Þ][\p{L}&'’-]+(?:\s+[A-ZÀ-ÖØ-Þ][\p{L}&'’-]+){0,5}\s+(?:SARL|SASU|SAS|SA|SNC|SCI|GIE))(?![\p{L}])/gu;

// English/international organizations such as "Northwind Clinic".
const ORG_SUFFIX =
  /\b[A-Z][A-Za-z&]{1,}(?:\s+[A-Z][A-Za-z&]{1,}){0,3}\s+(?:Inc|LLC|Ltd|GmbH|Clinic|Hospital|Bank|University|Labs|Studio)\b/g;

// Honorific + name, including French titles and Maghrebi particles.
const TITLED_PERSON_RE =
  /(?<![\p{L}])(?:Monsieur|Madame|Mademoiselle|Mme|Mlle|Mrs|Mr|Ms|Mx|Dr|Prof|Pr|Me|M)\.?\s+[A-ZÀ-ÖØ-Þ][\p{L}'’-]+(?:\s+(?:(?:El|Al|Ben|De|Du|Da|Van|Von|Le|La|Ech|Er|Es|Ould|Ait)\s+)?[A-ZÀ-ÖØ-Þ][\p{L}'’-]+){0,3}/gu;

const NAME =
  /(?<![\p{L}])[A-ZÀ-ÖØ-Þ][\p{L}'’-]{2,}(?:\s+(?:(?:El|Al|Ben|De|Du|Da|Van|Von|Le|La|Ech|Er|Es|Ould|Ait)\s+)?[A-ZÀ-ÖØ-Þ][\p{L}'’-]{1,}){1,2}(?![\p{L}])/gu;

const RULES: Rule[] = [
  // High-precision structured identifiers first: they win overlaps.
  {
    kind: "EMAIL",
    group: 1,
    re: /(?:^|[\s(])([A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,6})\b/gi,
  },
  {
    kind: "IBAN",
    group: 1,
    re: /\bIBAN\b[\s:.-]{0,3}([A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){1,6}(?:[ ]?[A-Z0-9]{1,4}))\b/gi,
  },
  {
    kind: "IBAN",
    re: /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){1,6}(?:[ ]?[A-Z0-9]{1,4})\b/g,
    validate: ibanValid,
  },
  { kind: "ICE", group: 1, re: /\bICE\b[\s:.-]{0,3}(\d{15})\b/gi },
  {
    kind: "CIN",
    group: 1,
    re: /\bC\.?\s?I\.?\s?N\.?\b[\s:.-]{0,3}([A-Z]{1,2}\d{5,7})\b/gi,
  },
  {
    kind: "RIB",
    group: 1,
    re: /\bRIB\b[\s:.-]{0,3}(\d{3}(?:[\s.-]?\d{3})(?:[\s.-]?\d{4}){4}(?:[\s.-]?\d{2}))\b/gi,
  },
  // Unlabelled but checksum-valid ICE / RIB identifiers.
  { kind: "ICE", re: /\b\d{15}\b/g, validate: iceValid },
  {
    kind: "RIB",
    re: /\b\d{3}[ .-]?\d{3}[ .-]?(?:\d{4}[ .-]?){4}\d{2}\b/g,
    validate: ribValid,
  },
  {
    kind: "SIRET",
    re: /\b(?:\d{3}[ .]?\d{3}[ .]?\d{3}[ .]?\d{5}|\d{3}[ .]?\d{3}[ .]?\d{3}[ .]?\d{3}[ .]?\d{2})\b/g,
    validate: luhnValid,
  },
  {
    kind: "SIREN",
    re: /\b\d{3}[ .]?\d{3}[ .]?\d{3}\b/g,
    validate: luhnValid,
  },
  {
    kind: "NIR",
    re: /\b[12](?:[ ]?\d){4}(?:[ ]?(?:0[1-9]|[1-8]\d|9[0-5]|2[AB]|97[1-6]))(?:[ ]?\d){3}(?:[ ]?\d){3}(?:[ ]?\d){2}\b/g,
    validate: nirValid,
  },
  { kind: "SSN", re: /\b\d{3}-\d{2}-\d{4}\b/g },
  { kind: "CARD", re: /\b(?:\d{4}[ -]?){3}\d{3,4}\b/g },
  {
    kind: "IP",
    re: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g,
  },
  // French and Moroccan phone numbers (+212, +33, 06/07…).
  {
    kind: "PHONE",
    re: /(?<![\w+])(?:(?:\+212|00212|0)[\s.-]?[2567](?:[\s.-]?\d{2}){4}|(?:\+33|0033)[\s.-]?[1-9](?:[\s.-]?\d{2}){4}|0[1-9](?:[\s.-]?\d{2}){4})(?!\d)/g,
  },
  // US/Canadian phone numbers.
  {
    kind: "PHONE",
    re: /(?:\+\d{1,3}[\s.-])?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}\b/g,
  },
  { kind: "DATE", re: /\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}[/.]\d{1,2}[/.]\d{2,4})\b/g },
  { kind: "ZIP", re: /(?<!\d-)\b\d{5}(?:-\d{4})?(?![-\d])/g },
  {
    kind: "ADDRESS",
    re: /\b\d{1,5}\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,3}\s+(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Way|Court|Ct)\b/g,
  },
  { kind: "ADDRESS", group: 1, re: STREET_ADDRESS_RE },
  { kind: "ADDRESS", group: 1, re: NEIGHBORHOOD_RE },
  { kind: "ORG", group: 1, re: ORGANIZATION_RE },
  { kind: "ORG", re: ORG_SUFFIX },
  { kind: "PERSON", re: TITLED_PERSON_RE },
];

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
  // French / OCR form vocabulary.
  "Monsieur",
  "Madame",
  "Mademoiselle",
  "Mme",
  "Mlle",
  "Bonjour",
  "Merci",
  "Cordialement",
  "Salutations",
  "Objet",
  "Date",
  "Nom",
  "Prénom",
  "Prenom",
  "Adresse",
  "Téléphone",
  "Telephone",
  "Tél",
  "Tel",
  "Courriel",
  "Client",
  "Cliente",
  "Dossier",
  "Facture",
  "Contrat",
  "Devis",
  "Page",
  "Rue",
  "Avenue",
  "Boulevard",
  "Place",
  "Chemin",
  "Route",
  "Impasse",
  "Square",
  "Quartier",
  "Hay",
  "Royaume",
  "Maroc",
  "France",
  "Paris",
  "Casablanca",
  "Rabat",
  "Oujda",
  "Ville",
  "Code",
  "Postal",
  "Pays",
  "Lundi",
  "Mardi",
  "Mercredi",
  "Jeudi",
  "Vendredi",
  "Samedi",
  "Dimanche",
  "Janvier",
  "Février",
  "Fevrier",
  "Mars",
  "Avril",
  "Mai",
  "Juin",
  "Juillet",
  "Août",
  "Aout",
  "Septembre",
  "Octobre",
  "Novembre",
  "Décembre",
  "Decembre",
]);

function overlaps(spans: Span[], start: number, end: number) {
  return spans.some((s) => start < s.end && end > s.start);
}

function collect(text: string, rule: Rule, spans: Span[]) {
  const re = rule.re;
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    const group = rule.group ?? 0;
    const value = m[group];
    if (!value || !value.trim()) continue;
    const offset = m[0].indexOf(value);
    const start = m.index + (offset < 0 ? 0 : offset);
    const end = start + value.length;
    if (rule.validate && !rule.validate(value)) continue;
    if (overlaps(spans, start, end)) continue;
    spans.push({ start, end, value, kind: rule.kind });
    if (!re.global) break;
  }
}

export function anonymize(text: string, prior: Hit[] = [], strict = false): { text: string; hits: Hit[] } {
  const spans: Span[] = [];
  for (const rule of RULES) collect(text, rule, spans);

  NAME.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NAME.exec(text))) {
    const value = m[0];
    const first = value.split(/\s+/)[0] ?? "";
    if (STOP.has(first)) {
      NAME.lastIndex = m.index + first.length;
      continue;
    }
    if (overlaps(spans, m.index, m.index + value.length)) continue;
    const kind: EntityKind = /(?:Clinic|Hospital|Bank|University|Labs|Studio)$/.test(value)
      ? "ORG"
      : "PERSON";
    spans.push({ start: m.index, end: m.index + value.length, value, kind });
  }

  if (strict) {
    const one = /(?<![\p{L}])[A-ZÀ-ÖØ-Þ][\p{L}]{3,}(?![\p{L}])/gu;
    let hit: RegExpExecArray | null;
    while ((hit = one.exec(text))) {
      const value = hit[0];
      if (STOP.has(value)) continue;
      if (overlaps(spans, hit.index, hit.index + value.length)) continue;
      spans.push({ start: hit.index, end: hit.index + value.length, value, kind: "PERSON" });
    }
  }

  spans.sort((a, b) => a.start - b.start || b.end - a.end);

  const byValue = new Map<string, Hit>();
  const counts: Partial<Record<EntityKind, number>> = {};
  for (const h of prior) {
    byValue.set(`${h.kind}:${h.value}`, h);
    const n = Number(h.token.match(/_(\d+)]]$/)?.[1] ?? 0);
    counts[h.kind] = Math.max(counts[h.kind] ?? 0, n);
  }

  const hits: Hit[] = [];
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    const key = `${span.kind}:${span.value}`;
    let hit = byValue.get(key);
    if (!hit) {
      counts[span.kind] = (counts[span.kind] ?? 0) + 1;
      hit = {
        kind: span.kind,
        value: span.value,
        token: `[[${span.kind}_${counts[span.kind]}]]`,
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

export const SAMPLE = `Please review the intake for Elena Voss at Northwind Clinic.

She can be reached at elena.voss@northwind.clinic or +1 415 555 0148.
SSN on the form is 219-09-4412. Card used for the deposit: 4242 4242 4242 4242.
Appointment is 2026-03-14 at 88 Harbor Street, Oakland.
Internal note from Dr. Marcus Hale: patient lives near the clinic IP 10.4.12.88 was logged from the kiosk.`;
