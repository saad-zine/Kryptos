import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SAMPLE,
  anonymize,
  applySelection,
  restore,
  segments,
  validateIban,
  validateIce,
  validateLuhn,
  validateNir,
  validateRib,
  validateSiren,
  validateSiret,
} from "./anonymize.ts";

const IBAN_VALID = [
  "GB29 NWBK 6016 1331 9268 19",
  "DE89 3704 0044 0532 0130 00",
  "FR14 2004 1010 0505 0001 3M02 606",
  "ES91 2100 0418 4502 0005 1332",
  "IT60 X054 2811 1010 0000 0123 456",
];

const IBAN_INVALID = [
  "GB29 NWBK 6016 1331 9268 18",
  "DE89 3704 0044 0532 0130 01",
  "XX29 NWBK 6016 1331 9268 19",
  "GB29 NWBK 6016 1331 9268",
  "GB29 NWBK 6016 1331 9268 19X",
];

const LUHN_VALID = [
  "4111 1111 1111 1111",
  "5555 5555 5555 5557",
  "3782 8224 6310 005",
  "6011 1111 1111 1117",
  "4242 4242 4242 4242",
];

const LUHN_INVALID = [
  "4111 1111 1111 1112",
  "5555 5555 5555 5555",
  "3782 8224 6310 006",
  "6011 1111 1111 1118",
  "1234 5678 9012 345",
];

const SIREN_VALID = ["123 456 782", "732 829 320", "382 123 453", "999 999 998", "456 789 015"];
const SIREN_INVALID = ["123 456 783", "732 829 321", "382 123 454", "123 456 78"];

const SIRET_VALID = [
  "123 456 782 000 02",
  "732 829 320 000 09",
  "382 123 453 000 05",
  "999 999 998 000 01",
  "456 789 015 000 09",
];
const SIRET_INVALID = [
  "123 456 783 000 02",
  "123 456 782 000 03",
  "123 456 78 000 02",
  "123 456 782 00 02",
];

const NIR_VALID = [
  "1 84 03 75 056 123 08",
  "2 90 12 2A 001 456 18",
  "1 00 01 971 100 001 69",
  "2 99 06 13 002 789 56",
  "1 75 09 59 003 321 41",
];
const NIR_INVALID = [
  "1 84 03 75 056 123 09",
  "2 90 12 2A 001 456 19",
  "3 84 03 75 056 123 08",
  "1 84 13 75 056 123 08",
  "1 84 03 75 056 123",
];

const ICES = { valid: "001561191000066", invalid: "001234567000089" };
const RIBS = {
  valid: "011 519 0000012050005349 21",
  invalid: "007 780 0001234567890123 45",
};

test("IBAN mod-97 validation matches official examples", () => {
  for (const iban of IBAN_VALID) assert.equal(validateIban(iban), true, iban);
  for (const iban of IBAN_INVALID) assert.equal(validateIban(iban), false, iban);
});

test("Luhn validation accepts valid cards and rejects single-digit mutations", () => {
  for (const value of LUHN_VALID) assert.equal(validateLuhn(value), true, value);
  for (const value of LUHN_INVALID) assert.equal(validateLuhn(value), false, value);
});

test("SIREN and SIRET validation use Luhn over digit lengths 9 and 14", () => {
  for (const value of SIREN_VALID) assert.equal(validateSiren(value), true, value);
  for (const value of SIREN_INVALID) assert.equal(validateSiren(value), false, value);
  for (const value of SIRET_VALID) assert.equal(validateSiret(value), true, value);
  for (const value of SIRET_INVALID) assert.equal(validateSiret(value), false, value);
});

test("NIR validation handles Corsica and overseas departments", () => {
  for (const value of NIR_VALID) assert.equal(validateNir(value), true, value);
  for (const value of NIR_INVALID) assert.equal(validateNir(value), false, value);
});

test("ICE and RIB validation use their mod-97 checksums", () => {
  assert.equal(validateIce(ICES.valid), true);
  assert.equal(validateIce(ICES.invalid), false);
  assert.equal(validateIce("00156119100006"), false);
  assert.equal(validateRib(RIBS.valid), true);
  assert.equal(validateRib(RIBS.invalid), false);
  assert.equal(validateRib("011 519 0000012050005349"), false);
});

test("detection masks checksum-valid identifiers with canonical kinds", () => {
  for (const iban of IBAN_VALID) {
    const result = anonymize(`Virement vers ${iban}.`);
    assert.equal(result.hits.length, 1, iban);
    assert.equal(result.hits[0]?.kind, "IBAN");
    assert.equal(result.hits[0]?.value, iban);
    assert.equal(result.text, `Virement vers ${result.hits[0]?.token}.`);
  }
  for (const iban of IBAN_INVALID) {
    const result = anonymize(`Reference ${iban}.`);
    assert.equal(result.hits.some((h) => h.kind === "IBAN"), false, iban);
  }

  for (const card of LUHN_VALID) {
    const result = anonymize(`Carte ${card}.`);
    assert.deepEqual(
      result.hits.map((h) => [h.kind, h.value]),
      [["CARD", card]],
      card,
    );
  }
  for (const card of LUHN_INVALID) {
    const result = anonymize(`Numero ${card}.`);
    assert.equal(result.hits.some((h) => h.kind === "CARD"), false, card);
  }

  for (const siren of SIREN_VALID) {
    const result = anonymize(`SIREN ${siren}.`);
    assert.deepEqual(
      result.hits.map((h) => [h.kind, h.value]),
      [["ID", siren]],
      siren,
    );
  }
  for (const siren of SIREN_INVALID) {
    const result = anonymize(`SIREN ${siren}.`);
    assert.equal(
      result.hits.some((h) => h.kind === "ID" && h.value === siren),
      false,
      siren,
    );
  }

  for (const siret of SIRET_VALID) {
    const result = anonymize(`SIRET ${siret}.`);
    assert.deepEqual(
      result.hits.map((h) => [h.kind, h.value]),
      [["ID", siret]],
      siret,
    );
  }
  for (const siret of SIRET_INVALID) {
    const result = anonymize(`SIRET ${siret}.`);
    assert.equal(
      result.hits.some((h) => h.kind === "ID" && h.value === siret),
      false,
      siret,
    );
  }

  for (const nir of NIR_VALID) {
    const result = anonymize(`NIR ${nir}.`);
    assert.deepEqual(
      result.hits.map((h) => [h.kind, h.value]),
      [["SSN", nir]],
      nir,
    );
  }
  for (const nir of NIR_INVALID) {
    const result = anonymize(`NIR ${nir}.`);
    assert.equal(
      result.hits.some((h) => h.kind === "SSN" && h.value === nir),
      false,
      nir,
    );
  }
});

test("Moroccan ICE, RIB, CIN and MA IBAN rules mask labelled values and valid unlabelled ones", () => {
  assert.deepEqual(anonymize(`ICE ${ICES.valid}`).hits[0]?.value, ICES.valid);
  assert.deepEqual(anonymize(ICES.valid).hits.map((h) => h.kind), ["ID"]);
  assert.deepEqual(anonymize(ICES.invalid).hits, []);
  assert.deepEqual(
    anonymize(`ICE ${ICES.invalid}`).hits.map((h) => [h.kind, h.value]),
    [["ID", ICES.invalid]],
  );

  assert.deepEqual(anonymize(RIBS.valid).hits.map((h) => h.kind), ["BANK"]);
  assert.deepEqual(anonymize(RIBS.invalid).hits, []);
  assert.deepEqual(
    anonymize(`RIB ${RIBS.invalid}`).hits.map((h) => [h.kind, h.value]),
    [["BANK", RIBS.invalid]],
  );
  assert.deepEqual(anonymize(`RIB ${RIBS.valid}`).hits.map((h) => h.kind), ["BANK"]);

  assert.deepEqual(anonymize("CIN ab123456").hits.map((h) => [h.kind, h.value]), [["ID", "ab123456"]]);
  assert.deepEqual(anonymize("ab123456").hits, []);

  const okIban = "MA64 0115 1900 0001 2050 0053 4921";
  const badIban = "MA64 0077 8000 0123 4567 8901 2345";
  assert.deepEqual(anonymize(okIban).hits.map((h) => [h.kind, h.value]), [["IBAN", okIban]]);
  assert.deepEqual(anonymize(badIban).hits.map((h) => [h.kind, h.value]), [["IBAN", badIban]]);
  assert.deepEqual(
    anonymize(`IBAN: ${badIban}`).hits.map((h) => [h.kind, h.value]),
    [["IBAN", badIban]],
  );
});

test("checksum rules do not leak fragments of a larger identifier", () => {
  const labelledRib = "RIB 007 780 0001234567890123 45";
  const ribResult = anonymize(labelledRib);
  assert.deepEqual(
    ribResult.hits.map((h) => [h.kind, h.value]),
    [["BANK", "007 780 0001234567890123 45"]],
  );

  const iban = "IBAN MA64 0077 8000 0123 4567 8901 2345";
  const ibanResult = anonymize(iban);
  assert.deepEqual(
    ibanResult.hits.map((h) => [h.kind, h.value]),
    [["IBAN", "MA64 0077 8000 0123 4567 8901 2345"]],
  );
  assert.equal(ibanResult.hits.some((h) => h.kind === "CARD"), false);
});

test("clean prose does not trigger checksum rules", () => {
  const clean = "This is a normal sentence without any structured IDs.";
  assert.deepEqual(anonymize(clean).hits, []);
});

test("mixed document identifiers all get stable distinct tokens", () => {
  const text = [
    `IBAN: ${IBAN_VALID[0]}.`,
    `Card: ${LUHN_VALID[0]}.`,
    `SIRET: ${SIRET_VALID[0]}.`,
    `NIR: ${NIR_VALID[0]}.`,
    `ICE: ${ICES.invalid}.`,
    `RIB: ${RIBS.valid}.`,
  ].join(" ");
  const first = anonymize(text);
  const kinds = new Set(first.hits.map((h) => h.kind));
  for (const kind of ["IBAN", "CARD", "ID", "SSN", "BANK"] as const) {
    assert.equal(kinds.has(kind), true, kind);
  }
  assert.equal(new Set(first.hits.map((h) => h.token)).size, first.hits.length);
  assert.equal(restore(first.text, first.hits), text);

  const second = anonymize(`Again ${IBAN_VALID[0]} and ${LUHN_VALID[0]}.`, first.hits);
  for (const hit of second.hits) assert.equal(first.hits.find((h) => h.token === hit.token)?.value, hit.value);
});

test("monetary amounts are masked whole and keep plain numbers in clear", () => {
  for (const amount of [
    "1 250,00 MAD",
    "29758 MAD",
    "8 500,00 DH",
    "$1,250.50",
    "99,99 €",
    "€ 12,50",
    "1.250,50 EUR",
    "12 500,00MAD",
    "4500 dirhams",
    "1 000 US dollars",
  ]) {
    const result = anonymize(`Montant ${amount} paye.`);
    assert.deepEqual(
      result.hits.filter((h) => h.kind === "MONEY").map((h) => h.value),
      [amount],
      amount,
    );
  }
  for (const plain of ["2500 meters", "2500 MADRID", "nomad 2500", "9.5%"]) {
    const result = anonymize(plain);
    assert.equal(result.hits.some((h) => h.kind === "MONEY"), false, plain);
  }
});

test("the sample round-trips and supports per-token selection", () => {
  const { text, hits } = anonymize(SAMPLE);
  assert.equal(restore(text, hits), SAMPLE);
  assert.equal(text.includes("elena.voss@northwind.clinic"), false);
  assert.equal(text.includes("4242 4242 4242 4242"), false);
  const email = hits.find((h) => h.kind === "EMAIL");
  assert.ok(email);
  const toggled = applySelection(text, hits, [email.token]);
  assert.equal(toggled.includes(email.value), true);
  assert.equal(toggled.includes("4242 4242 4242 4242"), false);
  const parts = segments(text, hits, "tokens");
  assert.deepEqual(parts.map((p) => p.text).join(""), text);
  assert.equal(parts.some((p) => p.hit?.token === email.token), true);
});

test("PR expanded named-entity and address rules fold into canonical kinds", () => {
  const sentence =
    "Madame " + "C\u00e9lia" + " Naudin, " + "R\u00e9sidence" + " Al Andalous, quartier Al Qods.";
  assert.deepEqual(
    anonymize(sentence).hits.map((h) => [h.kind, h.value]),
    [
      ["PERSON", "Madame C\u00e9lia Naudin"],
      ["ADDRESS", "Al Andalous"],
      ["ADDRESS", "Al Qods"],
    ],
  );
  assert.deepEqual(
    anonymize("Groupe OCP SA et 45 avenue Mohammed V ? 75005.").hits.map((h) => [h.kind, h.value]),
    [
      ["ORG", "Groupe OCP SA"],
      ["ADDRESS", "45 avenue Mohammed V"],
      ["ADDRESS", "75005"],
    ],
  );
  // All-caps headings must not become loose person spans.
  assert.deepEqual(anonymize("NOT REAL DATA - SENTINEL VALUES").hits, []);
});

test("pure-LLM mode disables every deterministic rule", () => {
  const text =
    "Email amina.benali@example.ma, carte 4242 4242 4242 4242, et Amina Benali.";
  const start = text.indexOf("Amina Benali");
  const span = {
    start,
    end: start + "Amina Benali".length,
    kind: "PERSON" as const,
    score: 0.95,
    source: "groq" as const,
  };
  const pure = anonymize(text, [], true, [span], [], { rules: false });
  assert.deepEqual(
    pure.hits.map((h) => [h.kind, h.value, h.source]),
    [["PERSON", "Amina Benali", "groq"]],
  );
  assert.equal(pure.text.includes("amina.benali@example.ma"), true);
  assert.equal(pure.text.includes("4242 4242 4242 4242"), true);
  // Strict mode is a rule too: it must not add capitalised words.
  assert.deepEqual(anonymize("Atlas is here.", [], true, [], [], { rules: false }).hits, []);
  // Default rules still catch the email and card alongside model spans.
  const withRules = anonymize(text, [], false, [span]);
  assert.ok(withRules.hits.some((h) => h.kind === "EMAIL"));
  assert.ok(withRules.hits.some((h) => h.kind === "CARD"));
});
