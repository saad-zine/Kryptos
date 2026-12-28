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
import {
  HOSTED_DETECT_CHUNK_CHARS,
  HOSTED_DETECT_MAX_CHUNKS,
} from "@/lib/relay-provider";
import { relayGroqDetect } from "@/lib/relay";
import { relayHostedDetect, type HostedDetectOk } from "@/lib/relay-hosted";
import { quotaErrorMessage } from "@/lib/quota-core";
import { useQuotaStore } from "@/lib/quota-client";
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
  /** Set when the free hosted detector failed and built-in rules were used instead. */
  hostedError?: string;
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

export type HostedQuotaReason = "device" | "ip" | "unavailable";

/** Thrown when a hosted free run is refused or unavailable, after the limit UI is opened. */
export class HostedQuotaError extends Error {
  reason: HostedQuotaReason;
  constructor(message: string, reason: HostedQuotaReason) {
    super(message);
    this.name = "HostedQuotaError";
    this.reason = reason;
  }
}

/** Split text into hostable chunks on whitespace boundaries (never mid-word). */
export function hostedChunks(
  text: string,
  maxChars: number = HOSTED_DETECT_CHUNK_CHARS,
  maxChunks: number = HOSTED_DETECT_MAX_CHUNKS,
): { start: number; text: string }[] {
  const chunks: { start: number; text: string }[] = [];
  let cursor = 0;
  while (cursor < text.length && chunks.length < maxChunks) {
    let end = Math.min(text.length, cursor + maxChars);
    if (end < text.length) {
      const slice = text.slice(cursor, end);
      const ws = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf(" "), slice.lastIndexOf("\t"));
      if (ws > Math.floor(slice.length * 0.5)) end = cursor + ws;
    }
    const piece = text.slice(cursor, end);
    if (piece.trim()) chunks.push({ start: cursor, text: piece });
    cursor = end;
    while (cursor < text.length && /\s/.test(text[cursor] ?? "")) cursor += 1;
  }
  return chunks;
}

type HostedChunk = { start: number; text: string };

async function callHostedDetect(
  chunks: HostedChunk[],
): Promise<{ results: { text: string; kind: string; score?: number }[][] }> {
  const res = await relayHostedDetect({ data: { chunks: chunks.map((chunk) => chunk.text) } });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      reason?: HostedQuotaReason;
    };
    const quota = useQuotaStore.getState();
    quota.applyHeaders(res.headers);
    const reason = body.reason;
    if (reason === "device" || reason === "ip" || reason === "unavailable") {
      quota.openLimit("anonymize", reason);
      throw new HostedQuotaError(
        body.error || quotaErrorMessage("anonymize", reason),
        reason,
      );
    }
    throw new Error(body.error || `Hosted detection failed (${res.status}).`);
  }
  const json = (await res.json().catch(() => null)) as HostedDetectOk | null;
  if (!json?.ok || !Array.isArray(json.results)) {
    throw new Error("Hosted detection returned an unexpected payload.");
  }
  useQuotaStore.getState().applySnapshot(json.snapshot);
  return { results: json.results };
}

function mapHostedEntities(
  chunks: HostedChunk[],
  results: { text: string; kind: string; score?: number }[][],
): NerEntity[] {
  const entities: NerEntity[] = [];
  chunks.forEach((chunk, index) => {
    const rawEntities = results[index] ?? [];
    const taken: NerEntity[] = [];
    for (const raw of rawEntities) {
      const value = raw.text.trim();
      if (!value) continue;
      const kind = normalizeEntityKind(raw.kind) ?? "PERSON";
      if (isIgnoredChatWord(value)) continue;
      for (const span of spansFor(chunk.text, value, kind, raw.score ?? 0.9, taken)) {
        taken.push(span);
        entities.push({
          ...span,
          start: span.start + chunk.start,
          end: span.end + chunk.start,
        });
      }
    }
  });
  return entities;
}

/** Metered Groq detection through the Kryptos server (free tier). */
export async function detectHostedGroq(
  text: string,
  signal?: AbortSignal,
): Promise<DetectResult | null> {
  const chunks = hostedChunks(text);
  if (chunks.length === 0) {
    return { model: "hosted", device: "hosted", ms: 0, entities: [] };
  }
  const started = performance.now();
  const { results } = await callHostedDetect(chunks);
  if (signal?.aborted) return null;
  return {
    model: "free hosted",
    device: "hosted",
    ms: Math.round(performance.now() - started),
    entities: mapHostedEntities(chunks, results),
  };
}

/**
 * Spend one anonymize run to detect every page of a document in a single
 * hosted request. Returns spans bucketed per page index.
 */
export async function detectHostedDocumentSpans(
  pageTexts: string[],
  signal?: AbortSignal,
): Promise<NerSpan[][]> {
  const perPage: NerSpan[][] = pageTexts.map(() => []);
  const chunks: { page: number; start: number; text: string }[] = [];
  let budget = HOSTED_DETECT_CHUNK_CHARS * HOSTED_DETECT_MAX_CHUNKS;
  for (let page = 0; page < pageTexts.length && chunks.length < HOSTED_DETECT_MAX_CHUNKS; page += 1) {
    const text = pageTexts[page] ?? "";
    if (!text.trim() || budget <= 0) continue;
    const pageChunks = hostedChunks(
      text,
      Math.min(HOSTED_DETECT_CHUNK_CHARS, budget),
      HOSTED_DETECT_MAX_CHUNKS - chunks.length,
    );
    for (const chunk of pageChunks) {
      chunks.push({ page, start: chunk.start, text: chunk.text });
      budget -= chunk.text.length;
    }
  }
  if (chunks.length === 0) return perPage;
  const { results } = await callHostedDetect(chunks);
  if (signal?.aborted) return perPage;
  chunks.forEach((chunk, index) => {
    const found = mapHostedEntities(
      [{ start: 0, text: chunk.text }],
      [results[index] ?? []],
    );
    for (const span of found) {
      perPage[chunk.page].push({
        ...span,
        start: span.start + chunk.start,
        end: span.end + chunk.start,
      });
    }
  });
  return perPage;
}

export type DetectPiiOptions = {
  threshold?: number;
  timeoutMs?: number;
  groq?: GroqConfig | null;
  /** Pure-LLM mode: Groq only, skipping the local model, rules and glossary. */
  groqOnly?: boolean;
  /** Use the metered hosted detector when no BYOK Groq key is configured. */
  hosted?: boolean;
  /** Pre-fetched hosted spans for this exact text (documents share one run). */
  hostedSpans?: NerSpan[];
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
  const hostedEnabled = Boolean(options.hosted) && !groqConfig;
  const hostedSpans =
    hostedEnabled && options.hostedSpans
      ? options.hostedSpans.map((span) => ({
          label: span.kind,
          kind: span.kind,
          start: span.start,
          end: span.end,
          text: text.slice(span.start, span.end),
          score: span.score ?? 0.9,
          source: span.source ?? ("groq" as const),
        }))
      : null;

  // Pure-LLM mode: Groq is the only detector — no local model, rules or glossary.
  if (options.groqOnly) {
    if (!groqConfig && hostedEnabled) {
      let hosted: NerEntity[];
      if (hostedSpans) {
        hosted = hostedSpans;
      } else {
        const chunks = hostedChunks(text);
        hosted =
          chunks.length === 0 ? [] : mapHostedEntities(chunks, (await callHostedDetect(chunks)).results);
      }
      return {
        entities: hosted,
        local: null,
        groq: {
          model: "free hosted",
          device: "hosted",
          ms: Math.round(performance.now() - started),
          entities: hosted,
        },
        model: "free hosted",
        device: "hosted",
        ms: Math.round(performance.now() - started),
        online: true,
      };
    }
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
  const useHosted = hostedEnabled && (hostedSpans !== null || !useGroq);
  // When Groq or the hosted detector can answer, don't make the preview wait
  // a full local timeout.
  const localTimeout = options.timeoutMs ?? (useGroq || useHosted ? 8_000 : 20_000);
  let hostedError: string | undefined;
  const hostedPromise: Promise<DetectResult | null> = hostedSpans
    ? Promise.resolve({
        model: "free hosted",
        device: "hosted",
        ms: 0,
        entities: hostedSpans,
      })
    : useHosted
      ? detectHostedGroq(text, options.signal).catch((err) => {
          if (err instanceof HostedQuotaError) throw err;
          hostedError = err instanceof Error ? err.message : "Free hosted detector unavailable.";
          return null;
        })
      : Promise.resolve(null);
  const [local, groq, hosted] = await Promise.all([
    detectNer(text, {
      threshold: options.threshold,
      timeoutMs: localTimeout,
      signal: options.signal,
    }),
    useGroq && groqConfig
      ? detectGroq(text, groqConfig, options.signal)
      : Promise.resolve(null),
    hostedPromise,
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
    ...(hosted?.entities ?? []),
    ...(groq?.entities ?? []),
    ...(local?.entities ?? []),
  ];
  const modelParts = [groq?.model, hosted?.model, local?.model].filter((m): m is string =>
    Boolean(m),
  );
  return {
    entities,
    local,
    groq: groq ?? hosted,
    model: modelParts.length
      ? modelParts.join(" + ")
      : glossary.length > 0
        ? "regex + glossary"
        : "regex fallback",
    device: groq ? "groq" : hosted ? "hosted" : (local?.device ?? "unknown"),
    ms: Math.round(performance.now() - started),
    online: Boolean(local || groq || hosted),
    ...(hostedError ? { hostedError } : {}),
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
