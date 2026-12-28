// Kryptos Local replacement for the web server functions.
//
// When the desktop SPA is built (`VITE_DESKTOP=1`) Vite aliases
// `@/lib/relay` and `@/lib/relay-hosted` to this module. There is no server in
// the packaged app: BYOK chat, model discovery and Groq detection are proxied
// to the local Python relay sidecar (127.0.0.1:8124) so provider CORS rules do
// not matter.
//
// The metered free chat tier lives on the public website (`/api/free/*`). When
// the user has no API key configured, chat falls back to that endpoint
// automatically; quota is enforced server-side per hashed IP (3 messages per
// UTC day) and never requires a key or a login. Desktop anonymization always
// uses the on-device model, so hosted detection is reported unavailable.

import type { QuotaSnapshot } from "@/lib/quota-core";
import type { GroqEntity } from "@/lib/relay-shared";

export type HostedCapabilities = {
  hostedChat: boolean;
  hostedDetect: boolean;
  chatModelLabel: string;
};

export type QuotaInfo = HostedCapabilities & {
  snapshot: QuotaSnapshot | null;
  error?: string;
};

export type HostedDetectOk = {
  ok: true;
  snapshot: QuotaSnapshot;
  results: GroqEntity[][];
};

export type HostedChatSession = {
  ok: true;
  pass: string;
  snapshot: QuotaSnapshot;
};

export const LOCAL_RELAY_URL = (
  (import.meta.env.VITE_LOCAL_RELAY_URL as string | undefined) || "http://127.0.0.1:8124"
).replace(/\/+$/, "");

const RELAY_DOWN =
  "Kryptos Local's engine isn't responding yet. It may still be starting up - wait a moment and try again.";

function jsonError(error: string, status = 502): Response {
  return new Response(JSON.stringify({ ok: false, error }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Read an error string out of the local relay's JSON error bodies. */
async function relayError(res: Response): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as {
    error?: unknown;
    detail?: unknown;
  };
  if (typeof body.error === "string" && body.error.trim()) return body.error;
  if (typeof body.detail === "string" && body.detail.trim()) return body.detail;
  if (Array.isArray(body.detail)) {
    const first = body.detail[0] as { msg?: unknown } | undefined;
    if (first && typeof first.msg === "string") return first.msg;
  }
  return `The local relay returned an error (${res.status}).`;
}

async function postRelay(path: string, payload: unknown): Promise<Response> {
  try {
    return await fetch(`${LOCAL_RELAY_URL}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    return jsonError(RELAY_DOWN, 503);
  }
}

// --- BYOK relay (`@/lib/relay`) ---------------------------------------------

export type ChatRelayInput = {
  provider: string;
  apiKey: string;
  model: string;
  baseUrl: string;
  messages: { role: "user" | "assistant"; content: string }[];
};

export async function relayChat({ data }: { data: ChatRelayInput }): Promise<Response> {
  const res = await postRelay("/v1/chat", data);
  if (!res.ok) {
    return jsonError(await relayError(res), res.status);
  }
  return res;
}

export async function relayModels({
  data,
}: {
  data: { provider: string; apiKey: string; baseUrl: string };
}): Promise<{ ok: true; models: string[] } | { ok: false; error: string }> {
  const res = await postRelay("/v1/models", data);
  const body = (await res.json().catch(() => null)) as
    | { ok: true; models?: string[] }
    | { ok: false; error?: string }
    | null;
  if (!res.ok || !body) {
    return { ok: false, error: body && "error" in body && body.error ? body.error : RELAY_DOWN };
  }
  if (body.ok && Array.isArray(body.models)) return { ok: true, models: body.models };
  return {
    ok: false,
    error: ("error" in body && body.error) || "Model discovery failed in the local relay.",
  };
}

export async function relayGroqDetect({
  data,
}: {
  data: { apiKey: string; model: string; text: string };
}): Promise<
  | { ok: true; model: string; entities: { text: string; kind: string; score?: number }[] }
  | { ok: false; error: string }
> {
  const res = await postRelay("/v1/detect", data);
  const body = (await res.json().catch(() => null)) as
    | { ok: true; model?: string; entities?: { text: string; kind: string; score?: number }[] }
    | { ok: false; error?: string }
    | null;
  if (!res.ok || !body) {
    return { ok: false, error: body && "error" in body && body.error ? body.error : RELAY_DOWN };
  }
  if (body.ok && Array.isArray(body.entities)) {
    return { ok: true, model: body.model ?? data.model, entities: body.entities };
  }
  return {
    ok: false,
    error: ("error" in body && body.error) || "Groq detection failed in the local relay.",
  };
}

// --- Free hosted chat (`@/lib/relay-hosted`) ---------------------------------
// Calls the public website's cross-origin desktop API. Quota is keyed by the
// hashed client IP on the server, so no cookie jar is needed inside the Tauri
// webview. `VITE_KRYPTOS_HOSTED_URL` overrides the base (loopback dev).

const DEFAULT_HOSTED_API = "https://kryptosai.vercel.app";
const HOSTED_UNREACHABLE =
  "Could not reach the free hosted chat tier. Check your connection, or add your own API key in Settings.";

function hostedBaseUrl(): string {
  const override = (import.meta.env.VITE_KRYPTOS_HOSTED_URL as string | undefined)?.trim();
  if (override) return override.replace(/\/+$/, "");
  if (typeof window !== "undefined") {
    const loc = window.location;
    const loopback = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(
      loc.hostname.toLowerCase(),
    );
    // Vite dev desktop (`http://localhost:1420`) talks to `npm run dev` on 3000.
    // Packaged Tauri origins are `http://tauri.localhost` or `tauri://localhost`;
    // the latter reports hostname "localhost" but a non-http scheme, so it uses
    // the public deployment instead.
    if (loopback && (loc.protocol === "http:" || loc.protocol === "https:")) {
      return "http://localhost:3000";
    }
  }
  return DEFAULT_HOSTED_API;
}

async function hostedFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${hostedBaseUrl()}/api/free${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
}

export async function relayQuota(): Promise<QuotaInfo> {
  try {
    const res = await hostedFetch("/quota", { method: "GET" });
    const body = (await res.json().catch(() => null)) as
      | (Partial<QuotaInfo> & { error?: string })
      | null;
    if (!res.ok || !body) {
      return {
        hostedChat: false,
        hostedDetect: false,
        chatModelLabel: "",
        snapshot: null,
        error: "Could not load the free tier status.",
      };
    }
    return {
      hostedChat: Boolean(body.hostedChat),
      hostedDetect: false,
      chatModelLabel: typeof body.chatModelLabel === "string" ? body.chatModelLabel : "",
      snapshot: body.snapshot ?? null,
      ...(body.error ? { error: body.error } : {}),
    };
  } catch {
    return {
      hostedChat: false,
      hostedDetect: false,
      chatModelLabel: "",
      snapshot: null,
      error: "Could not reach the free hosted chat tier.",
    };
  }
}

export type HostedChatInput = {
  messages: { role: "user" | "assistant"; content: string }[];
};

export type HostedChatRunInput = {
  pass: string;
  messages: { role: "user" | "assistant"; content: string }[];
};

export async function relayHostedChat({
  data,
}: {
  data: HostedChatInput;
}): Promise<Response> {
  try {
    return await hostedFetch("/chat", { method: "POST", body: JSON.stringify(data) });
  } catch {
    return jsonError(HOSTED_UNREACHABLE, 502);
  }
}

export async function relayHostedRefund({
  data,
}: {
  data: { kind: "chat" | "anonymize"; pass: string };
}): Promise<{ ok: boolean; snapshot: QuotaSnapshot | null }> {
  try {
    const res = await hostedFetch("/refund", { method: "POST", body: JSON.stringify(data) });
    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      snapshot?: QuotaSnapshot | null;
    } | null;
    return { ok: Boolean(body?.ok), snapshot: body?.snapshot ?? null };
  } catch {
    return { ok: false, snapshot: null };
  }
}

export async function relayHostedChatRun({
  data,
}: {
  data: HostedChatRunInput;
}): Promise<Response> {
  try {
    return await hostedFetch("/chat-run", { method: "POST", body: JSON.stringify(data) });
  } catch {
    // The run never got a reply: hand the pass back so the message is not counted.
    await relayHostedRefund({ data: { kind: "chat", pass: data.pass } });
    return jsonError(HOSTED_UNREACHABLE, 502);
  }
}

export async function relayHostedDetect(_args?: { data?: unknown }): Promise<Response> {
  return jsonError(
    "Kryptos Local anonymizes with the on-device model, not the hosted detector.",
    503,
  );
}
