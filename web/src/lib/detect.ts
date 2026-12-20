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
import { relayGroqDetect } from "@/lib/relay";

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

/** Why the local detector produced no spans. */
export type DetectFailure = "offline" | "timeout" | "error";

const OFFLINE_COOLDOWN_MS = 15_000;
let offlineUntil = 0;

function rememberOffline() {
  offlineUntil = Date.now() + OFFLINE_COOLDOWN_MS;
}

export function resetOfflineCooldown() {
  offlineUntil = 0;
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
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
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
    if (timedOut) {
      const timeout = new Error("The local model timed out.");
      timeout.name = "TimeoutError";
      throw timeout;
    }
    // A user-initiated cancel must not trip the offline cooldown.
    if (!signal?.aborted) rememberOffline();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function detectFailure(error: unknown, signal?: AbortSignal): DetectFailure {
  if (signal?.aborted) return "error";
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "timeout";
    if (/offline|failed to fetch|network|load failed/i.test(error.message)) return "offline";
  }
  return "error";
}

/** Detect PII with the fine-tuned model. Resolves null when the service is down. */
export async function detectNer(
  text: string,
  options: {
    timeoutMs?: number;
    threshold?: number;
    signal?: AbortSignal;
    onFailure?: (failure: DetectFailure) => void;
  } = {},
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
  } catch (error) {
    options.onFailure?.(detectFailure(error, options.signal));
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
  /** Present when the local model was unavailable, so the UI can say why. */
  localFailure?: DetectFailure;
  /** Present when an opted-in Groq scan failed. */
  groqFailure?: string;
  /** Whether the user configured Groq for this run. */
  groqConfigured?: boolean;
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

/** Detect PII with Groq. Resolves null when the call fails or the text is too long. */
export async function detectGroq(
  text: string,
  config: GroqConfig,
  signal?: AbortSignal,
  onFailure?: (message: string) => void,
): Promise<DetectResult | null> {
  const apiKey = config.apiKey.trim();
  const model = config.model.trim();
  if (!text.trim() || !apiKey || !model || text.length > GROQ_MAX_CHARS || signal?.aborted) {
    return null;
  }
  const started = performance.now();
  try {
    const result = await relayGroqDetect({ data: { apiKey, model, text } });
    if (signal?.aborted) return null;
    if (!result.ok) {
      onFailure?.(result.error || "Groq detection failed.");
      return null;
    }
    const entities: NerEntity[] = [];
    for (const raw of result.entities) {
      const value = raw.text.trim();
      if (!value) continue;
      const kind = normalizeEntityKind(raw.kind) ?? "PERSON";
      entities.push(...spansFor(text, value, kind, raw.score ?? 0.9, entities));
    }
    return {
      model: result.model || model,
      device: "groq",
      ms: Math.round(performance.now() - started),
      entities,
    };
  } catch (error) {
    onFailure?.(error instanceof Error ? error.message : "Groq detection failed.");
    return null;
  }
}

/**
 * Run the local fine-tuned model and, when configured, Groq in parallel and
 * merge their spans. The regex pass still runs in `anonymize()` on top.
 */
export async function detectPii(
  text: string,
  options: { threshold?: number; timeoutMs?: number; groq?: GroqConfig | null; signal?: AbortSignal } = {},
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
  // Long files skip Groq, so they get the full local timeout.
  const useGroq = Boolean(groqConfig && text.length <= GROQ_MAX_CHARS);
  // When Groq can answer, don't make the preview wait a full local timeout.
  const localTimeout = options.timeoutMs ?? (useGroq ? 8_000 : 20_000);
  let localFailure: DetectFailure | undefined;
  let groqFailure: string | undefined;
  const [local, groq] = await Promise.all([
    detectNer(text, {
      threshold: options.threshold,
      timeoutMs: localTimeout,
      signal: options.signal,
      onFailure: (failure) => {
        localFailure = failure;
      },
    }),
    useGroq && groqConfig
      ? detectGroq(text, groqConfig, options.signal, (message) => {
          groqFailure = message;
        })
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
      localFailure: "error",
      groqConfigured: useGroq,
    };
  }
  const entities = [...(groq?.entities ?? []), ...(local?.entities ?? [])];
  const modelParts = [groq?.model, local?.model].filter((m): m is string => Boolean(m));
  return {
    entities,
    local,
    groq,
    model: modelParts.length ? modelParts.join(" + ") : "regex fallback",
    device: groq ? "groq" : local?.device ?? "unknown",
    ms: Math.round(performance.now() - started),
    online: Boolean(local || groq),
    localFailure,
    groqFailure,
    groqConfigured: useGroq,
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
  options: { strict: boolean; threshold?: number; groq?: GroqConfig | null },
): Promise<MaskResult> {
  const bundle = await detectPii(source, {
    threshold: options.threshold,
    groq: options.groq,
  });
  const result = anonymize(source, prior, options.strict, bundle.entities);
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
