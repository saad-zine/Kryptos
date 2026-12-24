import { generateUniqueFake } from "./faker.ts";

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
  ZIP: "ADDRESS",
  ZIP_CODE: "ADDRESS",
  POSTAL_CODE: "ADDRESS",
  POSTCODE: "ADDRESS",
  ICE: "ID",
  CIN: "ID",
  SIREN: "ID",
  SIRET: "ID",
  NIR: "SSN",
  RIB: "BANK",
};

export function normalizeEntityKind(value: string): EntityKind | null {
  const key = value.trim().toUpperCase().replace(/[\s-]+/g, "_");
  if (isEntityKind(key)) return key;
  return KIND_ALIASES[key] ?? null;
}

export type HitSource = "model" | "regex" | "groq" | "glossary";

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

function onlyDigits(value: string): string {
  return value.replace(/\D/g, "");
}

function mod97(value: string): number {
  let remainder = 0;
  for (const digit of value) remainder = (remainder * 10 + Number(digit)) % 97;
  return remainder;
}

/** IBAN mod-97 validation after removing display spaces and upper-casing. */
export function validateIban(value: string): boolean {
  const clean = value.replace(/[\s-]/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(clean)) return false;
  const rearranged = clean.slice(4) + clean.slice(0, 4);
  let remainder = 0;
  for (const char of rearranged) {
    const digits =
      char >= "A" && char <= "Z" ? String(char.charCodeAt(0) - 55) : char;
    for (const digit of digits) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}

/** Luhn (mod 10) validation, used for payment cards and French company IDs. */
export function validateLuhn(value: string): boolean {
  const digits = [...onlyDigits(value)].map(Number);
  if (digits.length < 2) return false;
  let total = 0;
  for (let index = 0; index < digits.length; index += 1) {
    let digit = digits[digits.length - 1 - index];
    if (index % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    total += digit;
  }
  return total % 10 === 0;
}

export function validateIce(value: string): boolean {
  const digits = onlyDigits(value);
  return digits.length === 15 && mod97(digits) === 0;
}

export function validateRib(value: string): boolean {
  const digits = onlyDigits(value);
  if (digits.length !== 24) return false;
  const expected = 97 - ((mod97(digits.slice(0, 22)) * 100) % 97);
  return expected === Number(digits.slice(22));
}

export function validateNir(value: string): boolean {
  let clean = value.replace(/\s/g, "").toUpperCase();
  if (clean.length !== 15 && clean.length !== 16) return false;
  if (clean[0] !== "1" && clean[0] !== "2") return false;
  const department = clean.slice(5, 7);
  if (department === "2A") {
    clean = `${clean.slice(0, 5)}19${clean.slice(7)}`;
  } else if (department === "2B") {
    clean = `${clean.slice(0, 5)}18${clean.slice(7)}`;
  } else if (department === "97" && clean.length === 16) {
    clean = `${clean.slice(0, 5)}97${clean.slice(8)}`;
  }
  const first13 = clean.slice(0, 13);
  if (!/^\d{13}$/.test(first13)) return false;
  const expected = 97 - (mod97(first13) % 97);
  const given = Number(clean.slice(13, 15));
  return Number.isFinite(given) && expected === given;
}

export function validateSiren(value: string): boolean {
  const digits = onlyDigits(value);
  return digits.length === 9 && validateLuhn(digits);
}

export function validateSiret(value: string): boolean {
  const digits = onlyDigits(value);
  return digits.length === 14 && validateLuhn(digits);
}

function isEmbeddedIdentifier(text: string, start: number, end: number): boolean {
  const right = text.slice(end).replace(/^\s+/, "");
  if (/^\d/.test(right)) return true;
  const left = text.slice(0, start).replace(/\s+$/, "");
  if (!left) return false;
  const token = /\S+$/.exec(left)?.[0] ?? "";
  if (/^\d+$/.test(token)) return true;
  // A card/SIREN/ICE candidate inside an alphanumeric IBAN-like token.
  return /^[A-Za-z]{2}\d{2,}$/.test(token);
}

type Rule = {
  kind: EntityKind;
  re: RegExp;
  group?: number;
  validate?: (value: string) => boolean;
  embeddedGuard?: boolean;
};

const IBAN_CANDIDATE =
  "[A-Z]{2}\\d{2}(?:[ ]?[A-Z0-9]{4}){1,6}(?:[ ]?[A-Z0-9]{1,4})";
const RIB_CANDIDATE = "\\d{3}(?:[\\s.-]?\\d{3})(?:[\\s.-]?\\d{4}){4}(?:[\\s.-]?\\d{2})";
const NIR_CANDIDATE =
  "[12](?:[ ]?\\d){2}(?:[ ]?\\d){2}(?:[ ]?(?:0[1-9]|[1-8]\\d|9[0-5]|2[AB]|97[1-6]))(?:[ ]?\\d){3}(?:[ ]?\\d){3}(?:[ ]?\\d){2}";

// French / Maghrebi street lines such as "12 rue Hassan II" or "45 avenue Mohammed V".
const STREET_PARTICLE = "(?:de|du|des|la|le|les|el|al)";
const STREET_WORD = `(?:(?:d|l|qu)['\u2019])?[A-Z\u00C0-\u00D6\u00D8-\u00DE][\\p{L}'\u2019-]+`;
const STREET_NAME =
  `(?:(?:${STREET_PARTICLE})\\s+)*${STREET_WORD}` +
  `(?:\\s+(?:(?:${STREET_PARTICLE})\\s+)*${STREET_WORD}){0,4}` +
  `(?:\\s+[IVX]{1,4}\\b)?`;
const STREET_ADDRESS_RE = new RegExp(
  `\\b(\\d{1,4}[,.]?\\s+(?:[Rr]ue|[Aa]venue|[Aa]v\\.?|[Bb]d\\.?|[Bb]oulevard|[Pp]lace|[Cc]hemin|` +
    `[Rr]oute|[Ii]mpasse|[Aa]ll[\u00E9e]e|[Ss]quare)\\s+${STREET_NAME})`,
  "gu",
);

// Neighbourhoods such as "quartier Al Qods" or "hay Salam".
const NEIGHBORHOOD_RE =
  /(?:\b(?:[Qq]uartier|[Hh]ay)\s+)([A-Z\u00C0-\u00D6\u00D8-\u00DE][\p{L}'\u2019-]+(?:\s+[A-Z\u00C0-\u00D6\u00D8-\u00DE][\p{L}'\u2019-]+){0,3})/gu;

// Residences / buildings such as "Résidence Al Andalous" or "Immeuble Atlas".
const RESIDENCE_RE =
  /(?<![\p{L}])(?:[Rr][\u00E9e]sidence|Residence|[Ii]mmeuble|[Bb]\u00e2timent|[Bb]atiment)\s+((?:[A-Z\u00C0-\u00D6\u00D8-\u00DE][\p{L}'\u2019-]+|\d{1,4})(?:\s+(?:[A-Z\u00C0-\u00D6\u00D8-\u00DE][\p{L}'\u2019-]+|\d{1,4})){0,4})/gu;

// Legal entities such as "Atlas Conseil SARL".
const ORGANIZATION_RE =
  /(?<![\p{L}])([A-Z\u00C0-\u00D6\u00D8-\u00DE][\p{L}&'\u2019-]+(?:\s+[A-Z\u00C0-\u00D6\u00D8-\u00DE][\p{L}&'\u2019-]+){0,5}\s+(?:SARL|SASU|SAS|SA|SNC|SCI|GIE))(?!\S)/gu;

// English/international organizations such as "Northwind Clinic".
const ORG_SUFFIX =
  /\b[A-Z][A-Za-z&]{1,}(?:\s+[A-Z][A-Za-z&]{1,}){0,3}\s+(?:Inc|LLC|Ltd|GmbH|Clinic|Hospital|Bank|University|Labs|Studio)\b/g;

// Honorific + name, including French titles and Maghrebi particles.
const TITLED_PERSON_RE =
  /(?<![\p{L}])(?:Monsieur|Madame|Mademoiselle|Mme|Mlle|Mrs|Mr|Ms|Mx|Dr|Prof|Pr|Me|M)\.?\s+[A-Z\u00C0-\u00D6\u00D8-\u00DE][\p{L}'\u2019-]+(?:\s+(?:(?:d['\u2019]|El|Al|Ben|De|Du|Da|Van|Von|Le|La|Ech|Er|Es|Ould|Ait|Des|Del|Ibn|Abu|Abou)\s+)?[A-Z\u00C0-\u00D6\u00D8-\u00DE][\p{L}'\u2019-]+){0,3}/gu;

const RULES: Rule[] = [
  { kind: "EMAIL", re: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi },
  // Labelled identifiers are conservative: mask the candidate even when its
  // checksum is malformed, because the context says it is an identifier.
  {
    kind: "IBAN",
    re: new RegExp(`\\bIBAN\\b[\\s:.\\-]{0,3}(${IBAN_CANDIDATE})\\b`, "gi"),
    group: 1,
  },
  {
    kind: "ID",
    re: /\bICE\b[\s:.-]{0,3}(\d{15})\b/gi,
    group: 1,
  },
  {
    kind: "ID",
    re: /\bC\.?\s?I\.?\s?N\.?\b[\s:.-]{0,3}([A-Z]{1,2}\d{5,7})\b/gi,
    group: 1,
  },
  {
    kind: "BANK",
    re: new RegExp(`\\bRIB\\b[\\s:.\\-]{0,3}(${RIB_CANDIDATE})\\b`, "gi"),
    group: 1,
  },
  // Unlabelled structured identifiers only count when their checksum checks
  // out, keeping random account-like numbers, dates and counts in clear.
  {
    kind: "IBAN",
    re: new RegExp(`\\b${IBAN_CANDIDATE}\\b`, "g"),
    validate: validateIban,
  },
  // Moroccan IBANs are always treated as identifiers even when the printed
  // checksum is invalid; the fixed MA + 24 character shape is distinctive.
  { kind: "IBAN", re: /\bMA\d{2}(?:[ ]?[0-9A-Z]{4}){6}\b/gi },
  { kind: "MONEY", re: MONEY_RE },
  { kind: "SSN", re: /\b\d{3}-\d{2}-\d{4}\b/g },
  // Checksum-validated identifiers come before the generic card shape: a
  // spaced SIRET, NIR or ICE is 14-15 digits and could otherwise pass Luhn
  // and be labelled as a payment card.
  {
    kind: "ID",
    re: /\b\d{3}[ .]?\d{3}[ .]?\d{3}[ .]?\d{3}[ .]?\d{2}\b|\b\d{3}[ .]?\d{3}[ .]?\d{3}[ .]?\d{5}\b/g,
    validate: validateSiret,
    embeddedGuard: true,
  },
  {
    kind: "ID",
    re: /\b\d{3}[ .]?\d{3}[ .]?\d{3}\b/g,
    validate: validateSiren,
    embeddedGuard: true,
  },
  {
    kind: "SSN",
    re: new RegExp(`\\b${NIR_CANDIDATE}\\b`, "gi"),
    validate: validateNir,
    embeddedGuard: true,
  },
  {
    kind: "ID",
    re: /\b\d{15}\b/g,
    validate: validateIce,
    embeddedGuard: true,
  },
  {
    kind: "BANK",
    re: new RegExp(`\\b${RIB_CANDIDATE}\\b`, "g"),
    validate: validateRib,
    embeddedGuard: true,
  },
  {
    kind: "CARD",
    re: /\b(?:\d[ -]?){12,18}\d\b/g,
    validate: validateLuhn,
    embeddedGuard: true,
  },
  // Match phone shapes before loose dotted-shape rules; a dotted Moroccan
  // mobile such as 06.12.34.56.78 looks like an IPv4 address.
  { kind: "PHONE", re: /(?:\+\d{1,3}[\s.-])?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}\b/g },
  {
    kind: "PHONE",
    re: /(?<![\w+])(?:(?:\+212|00212|0)[\s.-]?[2567](?:[\s.-]?\d{2}){4}|(?:\+33|0033)[\s.-]?[1-9](?:[\s.-]?\d{2}){4}|0[1-9](?:[\s.-]?\d{2}){4})\b/g,
  },
  { kind: "IP", re: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g },
  { kind: "DATE", re: /\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}[/.]\d{1,2}[/.]\d{2,4})\b/g },
  // Postal codes (canonical ADDRESS kind keeps the UI/token vocabulary small).
  { kind: "ADDRESS", re: /(?<!\d-)\b\d{5}(?:-\d{4})?(?![-\d])/g },
  {
    kind: "ADDRESS",
    re: /\b\d{1,5}\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,3}\s+(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Way|Court|Ct)\b/g,
  },
  { kind: "ADDRESS", group: 1, re: STREET_ADDRESS_RE },
  { kind: "ADDRESS", group: 1, re: NEIGHBORHOOD_RE },
  { kind: "ADDRESS", group: 1, re: RESIDENCE_RE },
  { kind: "ORG", group: 1, re: ORGANIZATION_RE },
  { kind: "ORG", re: ORG_SUFFIX },
  { kind: "PERSON", re: TITLED_PERSON_RE },
];

// A name word starts uppercase and continues in lowercase (allowing
// apostrophes/hyphens and mixed-case surnames like McDonald). This keeps
// all-caps headings such as "NOT REAL DATA" out of the person rule.
const NAME_WORD =
  "[A-Z\\u00C0-\\u00D6\\u00D8-\\u00DE][\\p{Ll}'\\u2019-]+(?:[A-Z\\u00C0-\\u00D6\\u00D8-\\u00DE][\\p{Ll}'\\u2019-]+)*";
// Lowercase nobiliary particles that can appear between name words
// ("Dominique de Villepin", "Ibn Al Khattab").
const NAME_PARTICLE =
  "(?:d['\\u2019]|(?:[Ee]l|[Aa]l|[Bb]en|[Dd]e|[Dd]u|[Dd]a|[Vv]an|[Vv]on|[Ll]e|[Ll]a|[Ee]ch|[Ee]r|[Ee]s|[Oo]uld|[Aa]it|[Dd]es|[Dd]el|[Dd]ella|[Dd]i|[Ii]bn|[Aa]bu|[Aa]bou|[Tt]er|[Tt]en|[Ss]t|[Ss]aint)[ \\t]+)";
const NAME = new RegExp(
  `(?<![\\p{L}])${NAME_WORD}(?:[ \\t]+(?:${NAME_PARTICLE})?${NAME_WORD}){1,3}(?![\\p{L}])`,
  "gu",
);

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
  "Address",
  "Client",
  "Phone",
  "Date",
  "Amount",
  "Card",
  "Account",
  "Invoice",
  "Receipt",
  "Synthetic",
  "Sentinel",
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
  "Pr\u00e9nom",
  "Prenom",
  "Adresse",
  "T\u00e9l\u00e9phone",
  "Telephone",
  "T\u00e9l",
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
  "Résidence",
  "Residence",
  "Immeuble",
  "Bâtiment",
  "Batiment",
  "Avenue",
  "Boulevard",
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
  "F\u00e9vrier",
  "Fevrier",
  "Mars",
  "Avril",
  "Mai",
  "Juin",
  "Juillet",
  "Ao\u00fbt",
  "Aout",
  "Septembre",
  "Octobre",
  "Novembre",
  "D\u00e9cembre",
  "Decembre",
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

/** Case- and whitespace-insensitive key for locally suppressed values. */
export function suppressionKey(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function collect(
  text: string,
  rule: Rule,
  spans: Span[],
  suppressed?: ReadonlySet<string>,
) {
  const { re, kind } = rule;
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
    // Context rules wrap the candidate after a label, so the last occurrence
    // of the capture inside the match is the candidate itself.
    const offset = group === 0 ? 0 : m[0].lastIndexOf(value);
    const start = m.index + (offset < 0 ? 0 : offset);
    const end = start + value.length;
    if (rule.validate && !rule.validate(value)) continue;
    if (rule.embeddedGuard && isEmbeddedIdentifier(text, start, end)) continue;
    if (suppressed?.has(suppressionKey(value))) continue;
    if (overlaps(spans, start, end)) continue;
    spans.push({ start, end, value, kind, source: "regex" });
  }
}

export type AnonymizeOptions = {
  strategy?: "fake" | "placeholder";
  /** Run the deterministic regex/checksum/name/strict rules. Off for pure-LLM mode. */
  rules?: boolean;
};

export function anonymize(
  text: string,
  prior: Hit[] = [],
  strict = false,
  ner: NerSpan[] = [],
  suppressedValues: readonly string[] = [],
  strategyOrOptions: "fake" | "placeholder" | AnonymizeOptions = "fake",
): { text: string; hits: Hit[] } {
  const options: AnonymizeOptions =
    typeof strategyOrOptions === "string" ? { strategy: strategyOrOptions } : strategyOrOptions;
  const strategy = options.strategy ?? "fake";
  const rules = options.rules !== false;
  const suppressed = new Set(suppressedValues.map(suppressionKey).filter(Boolean));
  const ignoredChatWords = new Set([
    "hi", "hey", "hello", "heya", "yo", "sup", "ok", "okay", "yes", "no",
    "yeah", "yep", "nope", "thanks", "thank you", "please", "sorry", "bye",
    "bonjour", "bonsoir", "salut", "coucou", "merci", "salam", "marhaba", "ahlan",
  ]);

  // Model spans first, longest-first so a full address beats a stray number
  // inside it.
  const modelSpans: Span[] = [];
  for (const span of [...ner].sort(
    (a, b) => a.start - b.start || b.end - b.start - (a.end - a.start),
  )) {
    if (span.start < 0 || span.end <= span.start || span.end > text.length) continue;
    const value = text.slice(span.start, span.end);
    if (!value.trim()) continue;
    if (ignoredChatWords.has(suppressionKey(value))) continue;
    if (suppressed.has(suppressionKey(value))) continue;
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
  if (rules) {
    for (const rule of RULES) collect(text, rule, regexSpans, suppressed);
    collect(text, { kind: "ORG", re: ORG_SUFFIX }, regexSpans, suppressed);

    NAME.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = NAME.exec(text))) {
      const value = m[0];
      const first = value.split(/\s+/)[0] ?? "";
      if (STOP.has(first) || suppressed.has(suppressionKey(value))) {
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
      const one = /(?<![\p{L}])[A-Z\u00C0-\u00D6\u00D8-\u00DE][\p{L}]{3,}(?![\p{L}])/gu;
      let hit: RegExpExecArray | null;
      while ((hit = one.exec(text))) {
        const value = hit[0];
        if (STOP.has(value) || suppressed.has(suppressionKey(value))) continue;
        if (overlaps(regexSpans, hit.index, hit.index + value.length)) continue;
        regexSpans.push({ start: hit.index, end: hit.index + value.length, value, kind: "PERSON", source: "regex" });
      }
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
  const avoid = new Set<string>();
  for (const h of prior) {
    if (ignoredChatWords.has(suppressionKey(h.value))) continue;
    const key = `${h.kind}:${h.value}`;
    const tokenSeen = usedTokens.has(h.token);
    usedTokens.add(h.token);
    avoid.add(h.token);
    if (h.value) avoid.add(h.value);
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
      let token: string;
      if (strategy === "fake") {
        // Realistic surrogates (e.g. "Amara Okafor") instead of [[PERSON_1]].
        token = generateUniqueFake(span.kind, span.value, avoid, text);
        avoid.add(token);
        usedTokens.add(token);
      } else {
        let n = (counts[span.kind] ?? 0) + 1;
        token = `[[${span.kind}_${n}]]`;
        while (usedTokens.has(token)) {
          n += 1;
          token = `[[${span.kind}_${n}]]`;
        }
        counts[span.kind] = n;
        usedTokens.add(token);
      }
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
