// Realistic, deterministic surrogate values ("fakes") for detected entities.
//
// The model never sees real PII: each detected value is swapped for a stable
// fake of the same kind (a name for a name, an email for an email, ...). The
// mapping lives in the local hit ledger so replies can be restored on-device,
// exactly like placeholder tokens — just without ugly [[PERSON_1]] markers.

import type { EntityKind } from "./anonymize.ts";

const FIRST_NAMES = [
  "Amara",
  "Julian",
  "Sofia",
  "Mateo",
  "Nadia",
  "Elias",
  "Clara",
  "Rafael",
  "Leila",
  "Thomas",
  "Maya",
  "Hugo",
  "Ines",
  "Omar",
  "Elena",
  "Samir",
  "Nora",
  "Lucas",
  "Amina",
  "Victor",
  "Talia",
  "Adrian",
  "Selma",
  "Nolan",
  "Yara",
  "Felix",
  "Iris",
  "Karim",
  "Lina",
  "Theo",
] as const;

const LAST_NAMES = [
  "Okafor",
  "Bennett",
  "Marchetti",
  "Alvarez",
  "Haddad",
  "Lindqvist",
  "Moreau",
  "Sato",
  "Farouk",
  "Whitaker",
  "Castillo",
  "Novak",
  "Benali",
  "Ferreira",
  "Kowalski",
  "Dubois",
  "Rahman",
  "Silva",
  "Hoffmann",
  "Nair",
  "Toussaint",
  "Varga",
  "Amari",
  "Ellison",
  "Mercer",
  "Sorensen",
  "Aziz",
  "Laurent",
  "Vidal",
  "Keller",
] as const;

const ORG_PREFIXES = [
  "Northwind",
  "Helios",
  "Verdant",
  "Cobalt",
  "Meridian",
  "Lakeside",
  "Ironwood",
  "Solace",
  "Blue Harbor",
  "Copperline",
  "Aster",
  "Juniper",
  "Silvergate",
  "Orion",
  "Kestrel",
  "Halcyon",
  "Tidewater",
  "Lumen",
  "Beacon",
  "Ember",
] as const;

const ORG_SUFFIXES = [
  "Labs",
  "Group",
  "Partners",
  "Holdings",
  "Clinic",
  "Systems",
  "Consulting",
  "Logistics",
  "Studios",
  "Works",
  "Capital",
  "Health",
  "Softworks",
  "Traders",
  "Foundation",
] as const;

const EMAIL_DOMAINS = [
  "example.com",
  "example.org",
  "example.net",
  "mail.example",
  "inbox.example",
] as const;

const STREET_NAMES = [
  "Maple",
  "Harbor",
  "Cedar",
  "Linden",
  "Orchard",
  "Willow",
  "Chestnut",
  "Juniper",
  "Lilac",
  "Sycamore",
  "Rosewood",
  "Highland",
] as const;

const STREET_SUFFIXES = ["Street", "Avenue", "Lane", "Road", "Boulevard", "Way"] as const;

function hash(input: string): number {
  let value = 2166136261;
  for (let index = 0; index < input.length; index += 1) {
    value ^= input.charCodeAt(index);
    value = Math.imul(value, 16777619);
  }
  return value >>> 0;
}

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rand: () => number, list: readonly T[]): T {
  return list[Math.floor(rand() * list.length) % list.length];
}

function digits(rand: () => number, length: number): string {
  let out = "";
  for (let index = 0; index < length; index += 1) out += Math.floor(rand() * 10);
  return out;
}

function letters(rand: () => number, length: number): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  let out = "";
  for (let index = 0; index < length; index += 1) {
    out += alphabet[Math.floor(rand() * alphabet.length) % alphabet.length];
  }
  return out;
}

/** Replace every digit with a random digit, preserving separators and shape. */
function shapeDigits(original: string, rand: () => number): string {
  let out = "";
  for (const char of original) {
    out += /[0-9]/.test(char) ? String(Math.floor(rand() * 10)) : char;
  }
  return out;
}

/** Replace digits with random digits and ASCII letters with random letters. */
function shapeChars(original: string, rand: () => number): string {
  let out = "";
  for (const char of original) {
    if (/[0-9]/.test(char)) out += Math.floor(rand() * 10);
    else if (/[a-z]/.test(char)) out += String.fromCharCode(97 + Math.floor(rand() * 26));
    else if (/[A-Z]/.test(char)) out += String.fromCharCode(65 + Math.floor(rand() * 26));
    else out += char;
  }
  return out;
}

function luhnCheckDigit(partial: string): string {
  let total = 0;
  let double = true;
  for (let index = partial.length - 1; index >= 0; index -= 1) {
    let digit = Number(partial[index]);
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    total += digit;
    double = !double;
  }
  return String((10 - (total % 10)) % 10);
}

function fakeCard(original: string, rand: () => number): string {
  const digitCount = original.replace(/\D/g, "").length;
  const total = Math.max(13, Math.min(19, digitCount || 16));
  let body = String(4 + Math.floor(rand() * 5));
  while (body.length < total - 1) body += Math.floor(rand() * 10);
  const number = body + luhnCheckDigit(body);
  let cursor = 0;
  let out = "";
  for (const char of original) {
    if (/[0-9]/.test(char)) {
      out += number[cursor] ?? "0";
      cursor += 1;
    } else {
      out += char;
    }
  }
  if (cursor < number.length) out += number.slice(cursor);
  return out;
}

function mod97(value: string): number {
  let remainder = 0;
  for (const char of value) remainder = (remainder * 10 + Number(char)) % 97;
  return remainder;
}

function ibanDigits(value: string): string {
  let out = "";
  for (const char of value) {
    out += char >= "A" && char <= "Z" ? String(char.charCodeAt(0) - 55) : char;
  }
  return out;
}

function fakeIban(original: string, rand: () => number): string {
  const compact = original.replace(/[\s-]+/g, "");
  const countries = ["GB", "DE", "FR", "ES", "IT", "NL", "BE", "AT", "CH", "MA"];
  const country = pick(rand, countries);
  const length = Math.max(15, Math.min(34, compact.length || 22));
  let bban = "";
  while (bban.length < length - 4) {
    bban += rand() < 0.25 ? letters(rand, 1) : digits(rand, 1);
  }
  bban = bban.slice(0, length - 4);
  const check = String(98 - mod97(ibanDigits(`${bban}${country}00`))).padStart(2, "0");
  const iban = `${country}${check}${bban}`;
  // Re-apply the original spacing/punctuation pattern.
  let cursor = 0;
  let out = "";
  for (const char of original) {
    if (/[A-Za-z0-9]/.test(char)) {
      out += iban[cursor] ?? "0";
      cursor += 1;
    } else {
      out += char;
    }
  }
  if (cursor < iban.length) out += iban.slice(cursor);
  return out;
}

function fakeIp(rand: () => number): string {
  const blocks = ["192.0.2", "198.51.100", "203.0.113"];
  return `${pick(rand, blocks)}.${1 + Math.floor(rand() * 254)}`;
}

function fakeDate(original: string, rand: () => number): string {
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(original);
  const year = 2015 + Math.floor(rand() * 12);
  const month = 1 + Math.floor(rand() * 12);
  const day = 1 + Math.floor(rand() * 28);
  if (iso) {
    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }
  const slash = /^(\d{1,2})([/.])(\d{1,2})\2(\d{2,4})$/.exec(original);
  if (slash) {
    const sep = slash[2];
    const d = String(day).padStart(slash[1].length, "0");
    const m = String(month).padStart(slash[3].length, "0");
    const y = slash[4].length === 2 ? String(year % 100).padStart(2, "0") : String(year);
    return `${d}${sep}${m}${sep}${y}`;
  }
  return shapeDigits(original, rand);
}

function fakeAddress(original: string, rand: () => number): string {
  // Postal-code shaped values keep a postal-code shape.
  if (/^\d{5}(?:-\d{4})?$/.test(original)) {
    return original.length === 5
      ? digits(rand, 5)
      : `${digits(rand, 5)}-${digits(rand, 4)}`;
  }
  const number = 1 + Math.floor(rand() * 899);
  const street = pick(rand, STREET_NAMES);
  const suffix = pick(rand, STREET_SUFFIXES);
  if (/^\d{1,5}\s/.test(original) === false && /rue|avenue|boulevard|chemin|place/i.test(original)) {
    return `${number} ${pick(rand, ["rue", "avenue", "boulevard", "chemin"])} ${street}`;
  }
  return `${number} ${street} ${suffix}`;
}

function fakePhone(original: string, rand: () => number): string {
  const replace = (pattern: string) =>
    pattern.replace(/[0-9]/g, () => String(Math.floor(rand() * 10)));
  if (original.includes("+212")) return `+212 6${replace("## ## ## ##")}`;
  if (original.includes("+33")) return `+33 6 ${replace("## ## ## ##")}`;
  if (original.trim().startsWith("(")) return `(${replace("###")}) ${replace("###")}-${replace("####")}`;
  return shapeDigits(original, rand);
}

/**
 * Deterministic fake for a kind + original value. Passing a higher `attempt`
 * yields a different candidate so callers can resolve collisions.
 */
export function fakeFor(kind: EntityKind, value: string, attempt = 0): string {
  const rand = random(hash(`${kind}:${value}:${attempt}`));
  switch (kind) {
    case "PERSON":
      return `${pick(rand, FIRST_NAMES)} ${pick(rand, LAST_NAMES)}`;
    case "ORG":
      return `${pick(rand, ORG_PREFIXES)} ${pick(rand, ORG_SUFFIXES)}`;
    case "EMAIL": {
      const first = pick(rand, FIRST_NAMES).toLowerCase();
      const last = pick(rand, LAST_NAMES).toLowerCase();
      const domain = pick(rand, EMAIL_DOMAINS);
      return `${first}.${last}${Math.floor(rand() * 90 + 10)}@${domain}`;
    }
    case "PHONE":
      return fakePhone(value, rand);
    case "SSN":
      return shapeDigits(value, rand);
    case "ID":
      return shapeChars(value, rand);
    case "BANK":
      return shapeDigits(value, rand);
    case "CARD":
      return fakeCard(value, rand);
    case "IP":
      return fakeIp(rand);
    case "IBAN":
      return fakeIban(value, rand);
    case "MONEY":
      return shapeDigits(value, rand);
    case "DATE":
      return fakeDate(value, rand);
    case "ADDRESS":
      return fakeAddress(value, rand);
  }
}

function collides(candidate: string, used: ReadonlySet<string>): boolean {
  if (used.has(candidate)) return true;
  for (const existing of used) {
    if (!existing) continue;
    if (existing.includes(candidate) || candidate.includes(existing)) return true;
  }
  return false;
}

/** Pick a fake that does not clash with the original text or existing fakes. */
export function generateUniqueFake(
  kind: EntityKind,
  value: string,
  used: ReadonlySet<string>,
  originalText = "",
): string {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const candidate = fakeFor(kind, value, attempt);
    if (!candidate || candidate === value) continue;
    if (collides(candidate, used)) continue;
    if (originalText && originalText.includes(candidate)) continue;
    return candidate;
  }
  // Extremely unlikely (the candidate space is much larger than 1000), but
  // never return a colliding value: append the attempt index until unique.
  const base = fakeFor(kind, value, 1000);
  let suffix = 1;
  let fallback = `${base} ${suffix}`;
  while (collides(fallback, used) || (originalText && originalText.includes(fallback))) {
    suffix += 1;
    fallback = `${base} ${suffix}`;
  }
  return fallback;
}
