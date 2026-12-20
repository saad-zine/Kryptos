// Decide whether a PDF page's embedded text layer is trustworthy enough to
// skip OCR, or whether the page must be rasterised and read with Docling.
//
// A plain character count is not a quality check: a broken font mapping can
// produce 200 characters of replacement glyphs, private-use codes, or
// single-letter fragments. This module scores the actual characters/words and
// returns blocking reasons so the OCR path is chosen on meaningful text.

export const MIN_EMBEDDED_CHARS = 24;
export const MIN_EMBEDDED_SCORE = 0.6;
// A tiny helper type matching pdf.js TextItem entries we read.
export type EmbeddedTextItem = {
  str?: string;
  hasEOL?: boolean;
};

export type EmbeddedTextQuality = {
  usable: boolean;
  /** 0..1 confidence that the embedded text is real, readable text. */
  score: number;
  /** Non-whitespace character count. */
  characters: number;
  letters: number;
  tokens: number;
  reasons: string[];
};

export type EmbeddedPageText = {
  text: string;
  quality: EmbeddedTextQuality;
};

const MEANINGFUL = /[\p{L}\p{N}\p{M}]/u;
const LETTER_OR_NUMBER = /[\p{L}\p{N}]/u;
const GARBAGE = /[\p{Cc}\p{Co}\p{Cs}\p{Cn}\uFFFD]/u;
const PRIVATE_USE = /[\p{Co}]/u;
const REPLACEMENT = /\uFFFD/u;

/** Rebuild readable text from pdf.js items, honouring `hasEOL` line breaks. */
export function normalizeEmbeddedItems(items: readonly EmbeddedTextItem[]): string {
  const parts: string[] = [];
  for (const item of items) {
    if (!item || typeof item.str !== "string" || !item.str) continue;
    parts.push(item.str);
    parts.push(item.hasEOL ? "\n" : " ");
  }
  return parts
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function meaningfulLength(token: string): number {
  let count = 0;
  for (const char of token) {
    if (LETTER_OR_NUMBER.test(char)) count += 1;
  }
  return count;
}

/**
 * Score embedded text on character composition, word-likeness and repetition.
 * Clean French/English/Arabic text passes; garbage fonts and fragments fail.
 */
export function scoreEmbeddedText(text: string): EmbeddedTextQuality {
  const trimmed = text.trim();
  const counts = new Map<string, number>();
  let characters = 0;
  let letters = 0;
  let garbage = 0;
  let privateUse = 0;
  let replacements = 0;
  let controls = 0;

  for (const char of trimmed) {
    if (/\s/u.test(char)) continue;
    characters += 1;
    counts.set(char, (counts.get(char) ?? 0) + 1);
    if (MEANINGFUL.test(char)) letters += 1;
    if (GARBAGE.test(char)) {
      garbage += 1;
      if (PRIVATE_USE.test(char)) privateUse += 1;
      if (REPLACEMENT.test(char)) replacements += 1;
      if (/\p{Cc}/u.test(char)) controls += 1;
    }
  }

  const tokens = trimmed ? trimmed.split(/\s+/u).filter(Boolean) : [];
  let wordTokens = 0;
  let fragmentTokens = 0;
  for (const token of tokens) {
    const length = meaningfulLength(token);
    if (length >= 2) wordTokens += 1;
    else if (length === 1) fragmentTokens += 1;
  }

  let maxRepeat = 0;
  for (const count of counts.values()) {
    if (count > maxRepeat) maxRepeat = count;
  }

  const reasons: string[] = [];
  if (characters < MIN_EMBEDDED_CHARS) reasons.push("too_short");

  const visible = Math.max(1, characters);
  const garbageRatio = garbage / visible;
  const letterRatio = letters / visible;
  const wordRatio = tokens.length > 0 ? wordTokens / tokens.length : 0;
  const fragmentRatio = tokens.length > 0 ? fragmentTokens / tokens.length : 0;
  const repeatShare = characters > 0 ? maxRepeat / characters : 0;

  if (replacements > 0 && replacements / visible > 0.02) reasons.push("replacement_characters");
  if (privateUse > 0 && privateUse / visible > 0.05) reasons.push("private_use_characters");
  if (controls > 0 && controls / visible > 0.02) reasons.push("control_characters");
  if (garbageRatio > 0.08) reasons.push("garbage_characters");
  if (letterRatio < 0.5) reasons.push("too_few_letters");
  if (wordTokens === 0) reasons.push("no_words");
  else if (tokens.length >= 3 && wordRatio < 0.5) reasons.push("too_few_words");
  if (characters >= 20 && repeatShare > 0.45) reasons.push("repeated_characters");
  if (tokens.length >= 6 && fragmentRatio > 0.6) reasons.push("fragmented_words");

  const letterScore = Math.min(1, letterRatio / 0.85);
  const garbageScore = 1 - Math.min(1, garbageRatio * 10);
  const repetitionPenalty = characters >= 20 ? Math.max(0, repeatShare - 0.25) : 0;
  const raw =
    0.5 * letterScore +
    0.35 * wordRatio +
    0.15 * garbageScore -
    0.5 * repetitionPenalty;
  const score = Math.max(0, Math.min(1, Math.round(raw * 1000) / 1000));

  return {
    usable: reasons.length === 0 && score >= MIN_EMBEDDED_SCORE,
    score,
    characters,
    letters,
    tokens: tokens.length,
    reasons,
  };
}

/** Extract and evaluate the embedded text of one PDF page. */
export function evaluateEmbeddedText(items: readonly EmbeddedTextItem[]): EmbeddedPageText {
  const text = normalizeEmbeddedItems(items);
  return { text, quality: scoreEmbeddedText(text) };
}
