import { createServerFn } from "@tanstack/react-start";
import { ENTITY_KINDS } from "@/lib/anonymize";
import { isParseFailure, readableError, upstreamError } from "@/lib/relay-errors";
import {
  ENDPOINTS,
  MODEL_ENDPOINTS,
  groqDetectSchema,
  modelsSchema,
  schema,
} from "@/lib/relay-provider";
import { extractText, sseTextStream } from "@/lib/relay-stream";

const PLAIN_TEXT: ResponseInit = {
  headers: {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    "x-accel-buffering": "no",
  },
};

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const relayChat = createServerFn({ method: "POST" })
  .validator(schema)
  .handler(async ({ data }) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    const raw = (body: BodyInit, init?: ResponseInit) =>
      new Response(body, {
        ...init,
        headers: { ...(init?.headers ?? {}), "x-tss-raw": "true" },
      });
    try {
      const systemPrompt = [
        "The user routes messages through a local anonymization layer. Sensitive values are replaced with consistent fake surrogates (fake names, emails, amounts, etc.) — treat them as real context and answer naturally without guessing originals.",
        "",
        "Format your answer as clean Markdown so it reads well on screen:",
        "- Use `##` headings for sections and `**bold**` for short labels.",
        "- Use `-` bullets for lists and `1.` for numbered steps.",
        "- Put each list item on a single line and leave a blank line between paragraphs.",
        "- Never use hard line breaks to fake a list; write real Markdown.",
        "- Keep paragraphs short and lead with the point.",
      ].join("\n");
      const messages = [{ role: "system", content: systemPrompt }, ...data.messages];

      if (data.provider === "anthropic") {
        const res = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          signal: controller.signal,
          headers: {
            "content-type": "application/json",
            "x-api-key": data.apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model: data.model,
            max_tokens: 2048,
            system: systemPrompt,
            messages: data.messages,
            stream: true,
          }),
        });
        if (!res.ok) {
          const json = (await res.json().catch(() => ({}))) as {
            error?: { message?: string };
          };
          return raw(
            JSON.stringify({ ok: false, error: json.error?.message || `Upstream ${res.status}` }),
            { status: res.status }
          );
        }

        // Some gateways ignore `stream: true` and answer with one JSON body.
        const upstreamType = res.headers.get("content-type") || "";
        if (upstreamType.includes("application/json")) {
          const json = await res.json().catch(() => null);
          return raw(extractText(json), PLAIN_TEXT);
        }

        return raw(sseTextStream(res), PLAIN_TEXT);
      }

      const root = ENDPOINTS[data.provider] ?? data.baseUrl.replace(/\/$/, "");
      let res: Response | undefined;
      let lastError = "Relay failed";

      // gpt-oss occasionally emits malformed Harmony output that the provider
      // rejects; the same request usually succeeds when replayed.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          res = await fetch(`${root}/chat/completions`, {
            method: "POST",
            signal: controller.signal,
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${data.apiKey}`,
            },
            body: JSON.stringify({
              model: data.model,
              ...(data.provider === "groq" ? { max_completion_tokens: 1024 } : {}),
              messages,
              stream: true,
            }),
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : "Relay failed";
          lastError = message;
          if (attempt < 2) {
            await sleep(400 * (attempt + 1));
            continue;
          }
          return raw(JSON.stringify({ ok: false, error: message }), { status: 500 });
        }

        if (res.ok) break;

        const json = (await res.json().catch(() => ({}))) as unknown;
        lastError = upstreamError(json) || `Upstream ${res.status}`;
        const retryable =
          res.status === 429 || res.status >= 500 || isParseFailure(lastError, json);
        if (!retryable || attempt === 2) {
          return raw(JSON.stringify({ ok: false, error: readableError(lastError) }), {
            status: res.status,
          });
        }
        await sleep(400 * (attempt + 1));
      }

      if (!res || !res.ok) {
        return raw(JSON.stringify({ ok: false, error: readableError(lastError) }), { status: 502 });
      }

      // Some gateways ignore `stream: true` and answer with one JSON body.
      const upstreamType = res.headers.get("content-type") || "";
      if (upstreamType.includes("application/json")) {
        const json = await res.json().catch(() => null);
        return raw(extractText(json), PLAIN_TEXT);
      }

      return raw(sseTextStream(res), PLAIN_TEXT);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Relay failed";
      return raw(JSON.stringify({ ok: false, error: readableError(message) }), { status: 500 });
    } finally {
      clearTimeout(timer);
    }
  });

const GROQ_DETECT_PROMPT = [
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
  "- when a message is just a greeting or contains no personal/sensitive data, return {\"entities\":[]}.",
  "- no duplicates and no overlapping values.",
  '- When nothing sensitive is present, return {"entities":[]}.',
].join("\n");

type GroqEntity = { text: string; kind: string; score?: number };

function parseGroqEntities(content: string): GroqEntity[] | null {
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

/** Groq-backed PII detection for the Anonymize tab and chat attachments. */
export const relayGroqDetect = createServerFn({ method: "POST" })
  .validator(groqDetectSchema)
  .handler(async ({ data }) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${data.apiKey}`,
        },
        body: JSON.stringify({
          model: data.model,
          temperature: 0,
          max_completion_tokens: 2048,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: GROQ_DETECT_PROMPT },
            { role: "user", content: data.text },
          ],
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        choices?: { message?: { content?: string } }[];
        error?: unknown;
      };
      if (!res.ok) {
        return {
          ok: false as const,
          error: readableError(upstreamError(json) || `Groq ${res.status}`),
        };
      }
      const content = json.choices?.[0]?.message?.content ?? "";
      const entities = parseGroqEntities(content);
      if (!entities) {
        return { ok: false as const, error: "Groq returned an unexpected detection payload." };
      }
      return { ok: true as const, model: data.model, entities };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Groq detection failed";
      return { ok: false as const, error: readableError(message) };
    } finally {
      clearTimeout(timer);
    }
  });

export const relayModels = createServerFn({ method: "POST" })
  .validator(modelsSchema)
  .handler(async ({ data }) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      let url: string;
      const headers: Record<string, string> = {};

      if (data.provider === "anthropic") {
        url = "https://api.anthropic.com/v1/models";
        headers["x-api-key"] = data.apiKey;
        headers["anthropic-version"] = "2023-06-01";
      } else if (data.provider === "gemini") {
        url = `${MODEL_ENDPOINTS.gemini}/models?key=${encodeURIComponent(data.apiKey)}`;
      } else {
        const root = MODEL_ENDPOINTS[data.provider] ?? data.baseUrl.replace(/\/$/, "");
        url = `${root}/models`;
        headers.authorization = `Bearer ${data.apiKey}`;
      }

      const res = await fetch(url, { signal: controller.signal, headers });
      const json = (await res.json().catch(() => ({}))) as {
        data?: { id?: string }[];
        models?: { name?: string; supportedGenerationMethods?: string[] }[];
      };
      if (!res.ok) {
        return { ok: false as const, error: upstreamError(json) || `Upstream ${res.status}` };
      }

      const models =
        data.provider === "gemini"
          ? (json.models ?? [])
              .filter((model) => model.supportedGenerationMethods?.includes("generateContent"))
              .map((model) => model.name?.replace(/^models\//, ""))
          : (json.data ?? []).map((model) => model.id);
      const ids = [...new Set(models.filter((id): id is string => Boolean(id && id.trim())))].sort();
      return ids.length
        ? { ok: true as const, models: ids }
        : { ok: false as const, error: "The provider returned no usable models." };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Model discovery failed";
      return { ok: false as const, error: message };
    } finally {
      clearTimeout(timer);
    }
  });
