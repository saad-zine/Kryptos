import assert from "node:assert/strict";
import test from "node:test";
import {
  ENTITY_KINDS,
  anonymize,
  restore,
  validateIban,
  validateLuhn,
  type EntityKind,
} from "./anonymize.ts";
import { defaultReplacementForKind } from "./anonymize-decisions.ts";
import { fakeFor, generateUniqueFake } from "./faker.ts";

const SAMPLES: Record<EntityKind, string> = {
  PERSON: "Nadia Haddad",
  ORG: "Atlas Conseil",
  EMAIL: "nadia.haddad@northwind.clinic",
  PHONE: "+1 415 555 0148",
  SSN: "219-09-4412",
  ID: "AB123456",
  BANK: "011 519 0000012050005349 21",
  CARD: "4242 4242 4242 4242",
  IP: "10.4.12.88",
  IBAN: "GB29 NWBK 6016 1331 9268 19",
  MONEY: "$1,250.50",
  DATE: "2026-03-14",
  ADDRESS: "88 Harbor Street, Oakland",
};

test("fakes are deterministic, distinct from the original and realistically shaped", () => {
  for (const kind of ENTITY_KINDS) {
    const original = SAMPLES[kind];
    const fake = fakeFor(kind, original);
    assert.equal(fakeFor(kind, original), fake, `${kind} is deterministic`);
    assert.notEqual(fake, original, `${kind} differs from the original`);
    assert.ok(fake.length > 0, `${kind} is non-empty`);
  }

  assert.match(fakeFor("PERSON", SAMPLES.PERSON), /^[A-Z][a-z]+ [A-Z][a-z]+$/);
  assert.match(fakeFor("ORG", SAMPLES.ORG), /^[A-Za-z]+(?: [A-Za-z]+)+$/);
  assert.match(
    fakeFor("EMAIL", SAMPLES.EMAIL),
    /^[a-z]+\.[a-z]+\d{2}@(?:example\.(?:com|org|net)|mail\.example|inbox\.example)$/,
  );
  assert.match(fakeFor("PHONE", SAMPLES.PHONE), /^\+?\d[\d ()-]+\d$/);
  assert.match(fakeFor("SSN", SAMPLES.SSN), /^\d{3}-\d{2}-\d{4}$/);
  assert.match(fakeFor("IP", SAMPLES.IP), /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}$/);
  assert.match(fakeFor("DATE", SAMPLES.DATE), /^\d{4}-\d{2}-\d{2}$/);
  const birth = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(fakeFor("DATE", "14/07/1991"));
  assert.ok(birth, "slashed dates keep their shape");
  const birthYear = Number(birth[3]);
  assert.ok(birthYear >= 1972 && birthYear <= 2001, "a birth date becomes a plausible adult birth year");
  assert.match(fakeFor("ADDRESS", "Casablanca"), /^[A-Z][a-z]+$/, "city-only addresses stay cities");
  assert.match(fakeFor("ADDRESS", SAMPLES.ADDRESS), /^\d+ [A-Z][a-z]+ [A-Z][a-z]+(?:, [A-Z][a-z]+)?$/);
  assert.match(fakeFor("ADDRESS", "12 Rue Al Manar, Casablanca"), /^\d+ [A-Z][a-z]+ [A-Z][a-z]+, [A-Z][a-z]+$/);
  assert.ok(fakeFor("MONEY", SAMPLES.MONEY).startsWith("$"));
  assert.equal(fakeFor("MONEY", SAMPLES.MONEY).length, SAMPLES.MONEY.length);

  const card = fakeFor("CARD", SAMPLES.CARD);
  assert.equal(validateLuhn(card), true, "fake cards remain Luhn-valid");
  assert.equal(card.replace(/\D/g, "").length, 16);

  const iban = fakeFor("IBAN", SAMPLES.IBAN);
  assert.equal(validateIban(iban), true, "fake IBANs pass mod-97");
  assert.equal(iban.replace(/\s/g, "").length, SAMPLES.IBAN.replace(/\s/g, "").length);

  assert.notEqual(fakeFor("PERSON", SAMPLES.PERSON, 0), fakeFor("PERSON", SAMPLES.PERSON, 1));
});

test("generateUniqueFake avoids existing fakes and the original text", () => {
  const taken = new Set<string>();
  const originalText = `Notes about ${SAMPLES.PERSON} and ${SAMPLES.ORG}.`;
  for (let index = 0; index < 20; index += 1) {
    const fake = generateUniqueFake("PERSON", `Person ${index}`, taken, originalText);
    assert.equal(taken.has(fake), false);
    for (const existing of taken) {
      assert.equal(existing.includes(fake) || fake.includes(existing), false);
    }
    assert.equal(originalText.includes(fake), false);
    taken.add(fake);
  }

  const blocked = fakeFor("PERSON", SAMPLES.PERSON);
  const chosen = generateUniqueFake(
    "PERSON",
    SAMPLES.PERSON,
    new Set([blocked]),
    `The text already says ${blocked}.`,
  );
  assert.notEqual(chosen, blocked);
  assert.equal(`The text already says ${blocked}.`.includes(chosen), false);

  // An address that keeps its ", City" agrees with the standalone city fake
  // instead of colliding with it.
  const city = fakeFor("ADDRESS", "Casablanca");
  const street = generateUniqueFake("ADDRESS", "12 Rue Al Manar, Casablanca", new Set([city]), "Casablanca");
  assert.match(street, new RegExp(`, ${city}$`));
  assert.notEqual(street.split(",")[0], city);
});

test("default anonymize emits realistic stable fakes and restores them", () => {
  const text =
    "Reach Nadia Haddad at nadia.haddad@northwind.clinic or +1 415 555 0148. " +
    "Card 4242 4242 4242 4242 was used twice by Nadia Haddad.";
  const start = text.indexOf("Nadia Haddad");
  const repeat = text.lastIndexOf("Nadia Haddad");
  const personSpan = {
    start,
    end: start + "Nadia Haddad".length,
    kind: "PERSON" as const,
    source: "model" as const,
  };
  const repeatSpan = {
    start: repeat,
    end: repeat + "Nadia Haddad".length,
    kind: "PERSON" as const,
    source: "model" as const,
  };

  const first = anonymize(text, [], false, [personSpan, repeatSpan]);
  assert.equal(first.text.includes("Nadia Haddad"), false);
  assert.equal(first.text.includes("nadia.haddad@northwind.clinic"), false);
  assert.equal(first.text.includes("4242 4242 4242 4242"), false);
  assert.equal(first.text.includes("[["), false, "default output has no placeholder tokens");

  const person = first.hits.find((hit) => hit.kind === "PERSON");
  const email = first.hits.find((hit) => hit.kind === "EMAIL");
  const card = first.hits.find((hit) => hit.kind === "CARD");
  assert.ok(person && email && card);
  assert.equal(first.text.split(person.token).length - 1, 2, "repeated values reuse the same fake");
  assert.match(email.token, /@/);
  assert.equal(validateLuhn(card.token), true);
  assert.equal(restore(first.text, first.hits), text);

  const second = anonymize(text, first.hits, false, [personSpan, repeatSpan]);
  assert.equal(second.text, first.text, "ledger keeps fakes stable across passes");

  const placeholder = anonymize(text, [], false, [personSpan, repeatSpan], [], "placeholder");
  assert.ok(placeholder.text.includes("[[PERSON_1]]"), "legacy placeholder mode still works");
  assert.equal(restore(placeholder.text, placeholder.hits), text);
});

test("reclassified entities get a fresh realistic replacement", () => {
  const used = new Set([fakeFor("PERSON", "Nadia Haddad"), "[[ORG_1]]"]);
  const replacement = defaultReplacementForKind("ORG", "Nadia Haddad", used);
  assert.equal(replacement.startsWith("[["), false);
  assert.equal(used.has(replacement), false);
  assert.match(replacement, /^[A-Za-z]+(?: [A-Za-z]+)+$/);
});
