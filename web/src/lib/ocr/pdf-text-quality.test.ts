import assert from "node:assert/strict";
import test from "node:test";
import { evaluateEmbeddedText, normalizeEmbeddedItems, scoreEmbeddedText } from "./pdf-text-quality.ts";

test("accepts clean French, English and Arabic embedded text", () => {
  const samples = [
    "Madame Célia Naudin habite au 12 rue de l'Église à Paris.",
    "Invoice INV-2026-0042 for Alice Martin, total 128.50 EUR.",
    "المملكة المغربية البطاقة الوطنية للتعريف الاسم أحمد بن علي",
  ];
  for (const sample of samples) {
    const quality = scoreEmbeddedText(sample);
    assert.equal(quality.usable, true, `${sample}: ${quality.reasons.join(", ")}`);
    assert.deepEqual(quality.reasons, []);
    assert.ok(quality.score >= 0.6, `score ${quality.score}`);
  }
});

test("short embedded text is not trusted", () => {
  const quality = scoreEmbeddedText("Bonjour");
  assert.equal(quality.usable, false);
  assert.ok(quality.reasons.includes("too_short"));
});

test("replacement and private-use glyphs force OCR from the quality score", () => {
  const replacements = scoreEmbeddedText(
    "Madame Célia Naudin habite au 12 rue de l'Église \uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD",
  );
  assert.equal(replacements.usable, false);
  assert.ok(replacements.reasons.includes("replacement_characters"));

  const privateUse = scoreEmbeddedText(
    "Invoice number INV-2026-0042 \uE000\uE001\uE002\uE003\uE004\uE005\uE006\uE007",
  );
  assert.equal(privateUse.usable, false);
  assert.ok(privateUse.reasons.includes("private_use_characters"));
});

test("repeated characters and single-letter fragments are rejected", () => {
  const repeated = scoreEmbeddedText("a".repeat(80));
  assert.equal(repeated.usable, false);
  assert.ok(repeated.reasons.includes("repeated_characters"));

  const fragments = scoreEmbeddedText("A B C D E F G H I J K L M N O P Q R S");
  assert.equal(fragments.usable, false);
  assert.ok(fragments.reasons.includes("no_words"));
  assert.ok(fragments.reasons.includes("fragmented_words"));
});

test("bad text scores lower than clean text", () => {
  const clean = scoreEmbeddedText("Le contrat sera signé demain à Casablanca par Ahmed Benali.");
  const broken = scoreEmbeddedText("x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x");
  assert.ok(clean.score > broken.score);
  assert.equal(broken.usable, false);
});

test("normalises pdf.js items into readable lines", () => {
  const text = normalizeEmbeddedItems([
    { str: "Madame", hasEOL: false },
    { str: "Célia", hasEOL: false },
    { str: "Naudin", hasEOL: true },
    { str: "12 rue de l'Église", hasEOL: true },
    { str: "Paris", hasEOL: false },
    { str: "  ", hasEOL: false },
  ]);
  assert.equal(text, "Madame Célia Naudin\n12 rue de l'Église\nParis");
});

test("evaluateEmbeddedText returns both normalized text and quality", () => {
  const evaluated = evaluateEmbeddedText([
    { str: "Invoice INV-2026-0042 for Alice Martin", hasEOL: true },
  ]);
  assert.equal(evaluated.text, "Invoice INV-2026-0042 for Alice Martin");
  assert.equal(evaluated.quality.usable, true);
  assert.equal(evaluated.quality.tokens, 5);
});
