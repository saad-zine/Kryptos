// Pieces shared by the bring-your-own-key relay (`relay.ts`) and the metered
// hosted free tier (`relay-hosted.ts`). Server-only at runtime.

import { ENTITY_KINDS } from "@/lib/anonymize";
import { readableError, upstreamError } from "@/lib/relay-errors";

export const PLAIN_TEXT: ResponseInit = {
  headers: {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    "x-accel-buffering": "no",
  },
};

export function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Groq's OpenAI-compatible root; KRYPTOS_GROQ_BASE_URL lets tests use a local mock. */
export function groqBaseUrl(): string {
  const override = process.env.KRYPTOS_GROQ_BASE_URL?.trim();
  return (override || "https://api.groq.com/openai/v1").replace(/\/+$/, "");
}

/** Mark a Response as already-formed so TanStack Start streams it verbatim. */
export function raw(body: BodyInit, init?: ResponseInit): Response {
  return new Response(body, {
    ...init,
    headers: { ...(init?.headers ?? {}), "x-tss-raw": "true" },
  });
}

export function rawError(error: string, status = 500, headers?: Record<string, string>): Response {
  return raw(JSON.stringify({ ok: false, error }), {
    status,
    headers: { "content-type": "application/json", ...(headers ?? {}) },
  });
}

export const CHAT_SYSTEM_PROMPT = [
  "The user routes messages through a local anonymization layer. Sensitive values are replaced with consistent fake surrogates (fake names, emails, amounts, etc.) — treat them as real context and answer naturally without guessing originals.",
  "",
  "Format your answer as clean Markdown so it reads well on screen:",
  "- Use `##` headings for sections and `**bold**` for short labels.",
  "- Use `-` bullets for lists and `1.` for numbered steps.",
  "- Put each list item on a single line and leave a blank line between paragraphs.",
  "- Never use hard line breaks to fake a list; write real Markdown.",
  "- Keep paragraphs short and lead with the point.",
].join("\n");

export const GROQ_DETECT_PROMPT = [
  "You are a PII detection engine for a privacy tool.",
  "Find personal or sensitive values in the user's text and return them as exact substrings.",
  "",
  'Return only JSON in this shape: {"entities":[{"text":"exact value from the text","kind":"PERSON"}]}',
  `Allowed kinds: ${ENTITY_KINDS.join(", ")}.`,
  "Rules:",
  "- text must be copied exactly from the input, character for character.",
  "- include names, organisations, emails, phone numbers, government IDs, bank accounts, cards, IPs, IBANs, dates of birth, addresses and monetary amounts.",
  '- Monetary amounts use kind "MONEY" and must include the full amount together with its currency symbol, code or name, for example "12 500,00 MAD", "2500 DH", "$1,250.50", "€99.99", "2 500 درهم", "MAD 1 250,00" or "1.250,50 EUR". Detect every amount in salaries, invoices, totals, fees, balances, refunds, deposits and payment instructions, including Arabic-Indic digits.',
  "- Do not confuse monetary amounts with dates, phone numbers, card numbers, IBANs or bank account numbers; those keep their own kind.",
  "- do not include greetings, conversational filler (hello, hi, hey, thanks, ok, bonjour, salam, etc.), roles, generic words, headings, or public company names unless they identify the person.",
  '- when a message is just a greeting or contains no personal/sensitive data, return {"entities":[]}.',
  "- no duplicates and no overlapping values.",
  "- when nothing sensitive is present, return {\"entities\":[]}.",
].join("\n");

export type GroqEntity = { text: string; kind: string; score?: number };

export function parseGroqEntities(content: string): GroqEntity[] | null {
  const cleaned = content
    .trim()
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as { entities?: unknown };
    if (!Array.isArray(parsed.entities)) return null;
    const out: GroqEntity[] = [];
    for (const raw of parsed.entities) {
      if (!raw || typeof raw !== "object") continue;
      const entity = raw as { text?: unknown; kind?: unknown; score?: unknown };
      if (typeof entity.text !== "string" || !entity.text.trim()) continue;
      if (typeof entity.kind !== "string" || !entity.kind.trim()) continue;
      out.push({
        text: entity.text,
        kind: entity.kind.trim().toUpperCase(),
        ...(typeof entity.score === "number" ? { score: entity.score } : {}),
      });
    }
    return out;
  } catch {
    return null;
  }
}

export type GroqDetectCallResult =
  | { ok: true; entities: GroqEntity[] }
  | { ok: false; error: string; status: number };

/** One Groq chat-completions call that returns PII spans as JSON. */
export async function callGroqDetect(
  apiKey: string,
  model: string,
  text: string,
  signal?: AbortSignal,
): Promise<GroqDetectCallResult> {
  const res = await fetch(`${groqBaseUrl()}/chat/completions`, {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_completion_tokens: 2048,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: GROQ_DETECT_PROMPT },
        { role: "user", content: text },
      ],
    }),
  });
  const json = (await res.json().catch(() => ({}))) as {
    choices?: { message?: { content?: string } }[];
    error?: unknown;
  };
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      error: readableError(upstreamError(json) || `Groq ${res.status}`),
    };
  }
  const content = json.choices?.[0]?.message?.content ?? "";
  const entities = parseGroqEntities(content);
  if (!entities) {
    return { ok: false, status: 502, error: "Groq returned an unexpected detection payload." };
  }
  return { ok: true, entities };
}
