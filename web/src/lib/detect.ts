// Client for the local PII service (`python -m anonymizer.service`).
//
// The fine-tuned model runs locally in Python, so the browser talks to it over
// localhost. Everything degrades cleanly: if the service is not running the app
// falls back to the built-in regex pass and says so in the UI.

import {
  anonymize,
  normalizeEntityKind,
  type EntityKind,
  type Hit,
  type NerSpan,
} from "@/lib/anonymize";
import { suppressedValues } from "@/lib/feedback";
import { glossarySpans } from "@/lib/glossary";
import { relayGroqDetect } from "@/lib/relay";
import { useVault } from "@/lib/store";

export const DETECT_URL =
  (import.meta.env?.VITE_KRYPTO_DETECT_URL as string | undefined) ??
  (import.meta.env?.VITE_NEMO_DETECT_URL as string | undefined) ??
  "http://127.0.0.1:8123";

export type NerEntity = NerSpan & {
  label: string;
  text: string;
  source: string;
};

export type DetectResult = {
  model: string;
  device: string;
  ms: number;
  entities: NerEntity[];
};

const OFFLINE_COOLDOWN_MS = 15_000;
let offlineUntil = 0;

function rememberOffline() {
  offlineUntil = Date.now() + OFFLINE_COOLDOWN_MS;
}

export function serviceKnownOffline() {
  return Date.now() < offlineUntil;
}

async function request<T>(
  path: string,
  body: unknown,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  if (serviceKnownOffline()) throw new Error("offline");
  if (signal?.aborted) throw new Error("aborted");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await fetch(`${DETECT_URL}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`service ${res.status}`);
    return (await res.json()) as T;
  } catch (error) {
    // A user-initiated cancel must not trip the offline cooldown.
    if (!signal?.aborted) rememberOffline();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/** Detect PII with the fine-tuned model. Resolves null when the service is down. */
export async function detectNer(
  text: string,
  options: { timeoutMs?: number; threshold?: number; signal?: AbortSignal } = {},
): Promise<DetectResult | null> {
  if (!text.trim()) return { model: "none", device: "none", ms: 0, entities: [] };
  try {
    const raw = await request<{
      model: string;
      device: string;
      ms: number;
      entities: { label: string; kind: string; start: number; end: number; text: string; score: number; source: string }[];
    }>(
      "/detect",
      { text, threshold: options.threshold ?? 0.5 },
      options.timeoutMs ?? 20_000,
      options.signal,
    );
    return {
      model: raw.model,
      device: raw.device,
      ms: raw.ms,
      entities: raw.entities.map((e) => ({
        label: e.label,
        kind: normalizeEntityKind(e.kind) ?? "PERSON",
        start: e.start,
        end: e.end,
        text: e.text,
        score: e.score,
        source: e.source === "groq" ? "groq" : e.source === "regex" || e.source === "context" ? "regex" : "model",
      })),
    };
  } catch {
    return null;
  }
}

export type GroqConfig = { apiKey: string; model: string };

export const GROQ_MODELS = [
  "llama-3.3-70b-versatile",
  "openai/gpt-oss-120b",
  "openai/gpt-oss-20b",
  "llama-3.1-8b-instant",
];

/** Valid detector settings, or null when Groq detection is off or incomplete. */
export function configuredGroq(
  enabled: boolean,
  apiKey: string,
  model: string,
): GroqConfig | null {
  const key = apiKey.trim();
  const id = model.trim();
  if (!enabled || key.length < 8 || !id) return null;
  return { apiKey: key, model: id };
}

export type DetectBundle = {
  entities: NerEntity[];
  local: DetectResult | null;
  groq: DetectResult | null;
  model: string;
  device: string;
  ms: number;
  online: boolean;
};

// Groq's free tier has a low tokens-per-minute budget, so long files stay on
// the local model instead of failing halfway through detection.
const GROQ_MAX_CHARS = 24_000;

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function spansFor(
  text: string,
  value: string,
  kind: EntityKind,
  score: number,
  taken: NerEntity[],
) {
  const needle = value.trim();
  if (!needle) return [];
  // Models sometimes normalize NBSP/narrow spaces to plain spaces, which is
  // common in French and Moroccan amounts. Match any whitespace run in the
  // returned value against any whitespace run in the source.
  const pattern = escapeRegExp(needle).replace(/\s+/g, "[\\s\\u00A0\\u202F]+");
  const re = new RegExp(pattern, "g");
  const out: NerEntity[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    const start = match.index;
    const end = start + match[0].length;
    if (end <= start) {
      re.lastIndex += 1;
      continue;
    }
    if (
      taken.some((entity) => start < entity.end && end > entity.start) ||
      out.some((entity) => start < entity.end && end > entity.start)
    ) {
      continue;
    }
    out.push({ label: kind, kind, start, end, text: match[0], score, source: "groq" });
  }
  return out;
}

// Groq occasionally tags bare greetings/filler words as PERSON or ORG on short
// chat messages. Filter those out so "hello" never turns into a fake company.
const IGNORED_SHORT_WORDS = new Set([
  "hi",
  "hey",
  "hello",
  "heya",
  "yo",
  "sup",
  "ok",
  "okay",
  "yes",
  "no",
  "yeah",
  "yep",
  "nope",
  "thanks",
  "thank",
  "thank you",
  "please",
  "sorry",
  "bye",
  "goodbye",
  "test",
  "testing",
  "bonjour",
  "bonsoir",
  "salut",
  "coucou",
  "merci",
  "salam",
  "salam alaykoum",
  "marhaba",
  "ahlan",
]);

function isIgnoredChatWord(value: string) {
  const cleaned = value.trim().toLowerCase().replace(/^[.,!?;:'"]|[.,!?;:'"]$/g, "").trim();
  return IGNORED_SHORT_WORDS.has(cleaned);
}

function groqEntities(text: string, rawEntities: { text: string; kind: string; score?: number }[]) {
  const entities: NerEntity[] = [];
  for (const raw of rawEntities) {
    const value = raw.text.trim();
    if (!value) continue;
    const kind = normalizeEntityKind(raw.kind) ?? "PERSON";
    if (isIgnoredChatWord(value)) continue;
    entities.push(...spansFor(text, value, kind, raw.score ?? 0.9, entities));
  }
  return entities;
}

export type DetectPiiOptions = {
  threshold?: number;
  timeoutMs?: number;
  groq?: GroqConfig | null;
  /** Pure-LLM mode: Groq only, skipping the local model, rules and glossary. */
  groqOnly?: boolean;
  signal?: AbortSignal;
};

export type DetectGroqOptions = {
  /** Throw a readable error instead of returning null (pure-LLM mode). */
  strict?: boolean;
};

/** Detect PII with Groq. Resolves null when the call fails or times out, unless `strict` is set. */
export async function detectGroq(
  text: string,
  config: GroqConfig,
  signal?: AbortSignal,
  options: DetectGroqOptions = {},
): Promise<DetectResult | null> {
  const apiKey = config.apiKey.trim();
  const model = config.model.trim();
  const fail = (message: string): null => {
    if (options.strict) throw new Error(message);
    return null;
  };
  if (signal?.aborted) return null;
  if (!apiKey || !model) return fail("Groq detection needs an API key and model.");
  if (!text.trim()) {
    return options.strict ? { model, device: "groq", ms: 0, entities: [] } : null;
  }
  if (text.length > GROQ_MAX_CHARS) {
    return fail(
      `Groq detection supports up to ${GROQ_MAX_CHARS.toLocaleString()} characters per pass (got ${text.length.toLocaleString()}).`,
    );
  }
  const started = performance.now();
  // The relay allows 30s; pure LLM mode waits for its real error instead of
  // cutting it off at the shorter parallel-mode race.
  const timeoutMs = options.strict ? 35_000 : 10_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    const result = await Promise.race([
      relayGroqDetect({ data: { apiKey, model, text } }),
      timeout,
    ]);
    if (signal?.aborted) return null;
    if (!result) return fail("Groq detection timed out.");
    if (!result.ok) return fail(result.error || "Groq detection failed.");
    return {
      model: result.model || model,
      device: "groq",
      ms: Math.round(performance.now() - started),
      entities: groqEntities(text, result.entities),
    };
  } catch (err) {
    if (signal?.aborted) return null;
    if (options.strict) {
      throw err instanceof Error ? err : new Error("Groq detection failed.");
    }
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Run the local fine-tuned model and, when configured, Groq in parallel and
 * merge their spans. The regex pass still runs in `anonymize()` on top.
 * With `groqOnly`, only Groq runs and failures throw instead of falling back.
 */
export async function detectPii(
  text: string,
  options: DetectPiiOptions = {},
): Promise<DetectBundle> {
  if (!text.trim()) {
    return {
      entities: [],
      local: null,
      groq: null,
      model: "none",
      device: "none",
      ms: 0,
      online: false,
    };
  }
  const started = performance.now();
  const groqConfig =
    options.groq?.apiKey.trim() && options.groq.model.trim() ? options.groq : null;

  // Pure-LLM mode: Groq is the only detector — no local model, rules or glossary.
  if (options.groqOnly) {
    if (!groqConfig) {
      throw new Error(
        "Pure LLM mode needs a Groq API key and model. Add them in Detection options or turn Pure LLM off.",
      );
    }
    const groq = await detectGroq(text, groqConfig, options.signal, { strict: true });
    if (options.signal?.aborted) {
      return {
        entities: [],
        local: null,
        groq: null,
        model: "none",
        device: "none",
        ms: Math.round(performance.now() - started),
        online: false,
      };
    }
    return {
      entities: groq?.entities ?? [],
      local: null,
      groq,
      model: groq?.model ?? groqConfig.model,
      device: "groq",
      ms: Math.round(performance.now() - started),
      online: Boolean(groq),
    };
  }

  // Long files skip Groq, so they get the full local timeout.
  const useGroq = Boolean(groqConfig && text.length <= GROQ_MAX_CHARS);
  // When Groq can answer, don't make the preview wait a full local timeout.
  const localTimeout = options.timeoutMs ?? (useGroq ? 8_000 : 20_000);
  const [local, groq] = await Promise.all([
    detectNer(text, {
      threshold: options.threshold,
      timeoutMs: localTimeout,
      signal: options.signal,
    }),
    useGroq && groqConfig
      ? detectGroq(text, groqConfig, options.signal)
      : Promise.resolve(null),
  ]);
  if (options.signal?.aborted) {
    return {
      entities: [],
      local: null,
      groq: null,
      model: "none",
      device: "none",
      ms: Math.round(performance.now() - started),
      online: false,
    };
  }
  const glossary: NerEntity[] = glossarySpans(text, useVault.getState().glossary).map(
    (span) => ({
      label: span.kind,
      kind: span.kind,
      start: span.start,
      end: span.end,
      text: text.slice(span.start, span.end),
      score: 1,
      source: "glossary",
    }),
  );
  const entities = [
    ...glossary,
    ...(groq?.entities ?? []),
    ...(local?.entities ?? []),
  ];
  const modelParts = [groq?.model, local?.model].filter((m): m is string => Boolean(m));
  return {
    entities,
    local,
    groq,
    model: modelParts.length
      ? modelParts.join(" + ")
      : glossary.length > 0
        ? "regex + glossary"
        : "regex fallback",
    device: groq ? "groq" : local?.device ?? "unknown",
    ms: Math.round(performance.now() - started),
    online: Boolean(local || groq),
  };
}

export type MaskResult = {
  text: string;
  hits: Hit[];
  entities: number;
  online: boolean;
};

/** Detect spans with whichever detector is configured, then replace them locally. */
export async function detectAndMask(
  source: string,
  prior: Hit[],
  options: {
    strict: boolean;
    threshold?: number;
    groq?: GroqConfig | null;
    groqOnly?: boolean;
  },
): Promise<MaskResult> {
  const bundle = await detectPii(source, {
    threshold: options.threshold,
    groq: options.groq,
    groqOnly: options.groqOnly,
  });
  const result = anonymize(
    source,
    prior,
    options.strict,
    bundle.entities,
    suppressedValues(useVault.getState().suppressed),
    { rules: !options.groqOnly },
  );
  return {
    text: result.text,
    hits: result.hits.filter((hit) => result.text.includes(hit.token)),
    entities: bundle.entities.length,
    online: bundle.online,
  };
}

/** True when the service answers /health, used to show model status in the UI. */
export async function checkService(): Promise<{ ok: boolean; model?: string; device?: string }> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const res = await fetch(`${DETECT_URL}/health`, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return { ok: false };
    const json = (await res.json()) as { model?: string; device?: string };
    offlineUntil = 0;
    return { ok: true, model: json.model, device: json.device };
  } catch {
    rememberOffline();
    return { ok: false };
  }
}
