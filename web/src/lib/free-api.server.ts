// Cross-origin HTTP API for the desktop free tier (Kryptos Local).
//
// The desktop app has no server functions and no cookie jar: when the user has
// no bring-your-own-key configured, it calls these routes on the public site.
// Runs are metered server-side by hashed client IP — 3 hosted Groq chats per
// UTC day per network — and never expose the server-held Groq key.
//
// Protocol (mirrors the web hosted chat two-step flow):
//   GET  /api/free/quota    -> capabilities + remaining daily runs
//   POST /api/free/chat     -> spend one run, return a short-lived signed pass
//   POST /api/free/chat-run -> validate the pass and stream the Groq reply
//   POST /api/free/refund   -> idempotently give a failed run back
//
// Every route answers CORS preflight so the Tauri webview origin
// (`tauri://localhost` / `http://tauri.localhost`) can call it.

import { z } from "zod";
import { QUOTA_HEADERS, quotaErrorMessage, snapshotHeaders } from "@/lib/quota-core";
import {
  claimRunPass,
  consumeDesktopFreeRun,
  desktopQuotaSnapshot,
  refundDesktopRun,
  serverQuotaConfig,
  validateDesktopRunPass,
} from "@/lib/quota-server";
import { isParseFailure, readableError, upstreamError } from "@/lib/relay-errors";
import { hostedChatRunSchema, hostedChatSchema } from "@/lib/relay-provider";
import { CHAT_SYSTEM_PROMPT, groqBaseUrl, sleep } from "@/lib/relay-shared";
import { extractSseText, extractText } from "@/lib/relay-stream";

export type DesktopCapabilities = {
  hostedChat: boolean;
  hostedDetect: boolean;
  chatModelLabel: string;
};

const EXPOSE_HEADERS = Object.values(QUOTA_HEADERS).join(", ");

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
};

const TEXT_CORS = {
  ...CORS_HEADERS,
  "access-control-expose-headers": EXPOSE_HEADERS,
  "cache-control": "no-cache, no-transform",
  "content-type": "text/plain; charset=utf-8",
};

function apiResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      ...CORS_HEADERS,
      "access-control-expose-headers": EXPOSE_HEADERS,
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...(init.headers ?? {}),
    },
  });
}

function textResponse(body: BodyInit, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    headers: { ...TEXT_CORS, ...headers },
  });
}

export function freeApiOptions(): Response {
  return new Response(null, {
    status: 204,
    headers: { ...CORS_HEADERS, "access-control-expose-headers": EXPOSE_HEADERS },
  });
}

function chatMaxTokens(): number {
  const raw = Number(process.env.KRYPTOS_FREE_CHAT_MAX_TOKENS);
  if (Number.isFinite(raw) && raw >= 128) return Math.min(2048, Math.floor(raw));
  return 1024;
}

async function parseJson(request: Request): Promise<unknown | undefined> {
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// GET /api/free/quota
// ---------------------------------------------------------------------------

export async function handleFreeQuota(request: Request): Promise<Response> {
  const config = serverQuotaConfig();
  const capabilities: DesktopCapabilities = {
    hostedChat: config.hostedChat,
    // Desktop has its own unlimited on-device detector; hosted detection is web-only.
    hostedDetect: false,
    chatModelLabel: config.hostedChat ? `Free · ${config.freeChatModel}` : "",
  };
  if (!config.hostedChat) {
    return apiResponse({ ...capabilities, snapshot: null });
  }
  try {
    const snapshot = await desktopQuotaSnapshot(request);
    return apiResponse({ ...capabilities, snapshot });
  } catch (err) {
    console.error("[kryptos] desktop quota snapshot failed:", err);
    return apiResponse({
      ...capabilities,
      snapshot: null,
      error: "Could not read your free-tier usage right now.",
    });
  }
}

// ---------------------------------------------------------------------------
// POST /api/free/chat  (charge one run, issue a signed pass)
// ---------------------------------------------------------------------------

export async function handleFreeChatStart(request: Request): Promise<Response> {
  const config = serverQuotaConfig();
  if (!config.hostedChat) {
    return apiResponse(
      { ok: false, error: "Free hosted chat is not available on this deployment." },
      { status: 503 },
    );
  }
  const body = await parseJson(request);
  if (body === undefined) {
    return apiResponse({ ok: false, error: "Invalid JSON body." }, { status: 400 });
  }
  const parsed = hostedChatSchema.safeParse(body);
  if (!parsed.success) {
    return apiResponse({ ok: false, error: "Invalid free chat request." }, { status: 400 });
  }

  const outcome = await consumeDesktopFreeRun("chat", request);
  if (!outcome.allowed) {
    return apiResponse(
      {
        ok: false,
        error: quotaErrorMessage("chat", outcome.reason ?? "device", "desktop"),
        reason: outcome.reason,
      },
      {
        status: outcome.reason === "unavailable" ? 503 : 429,
        headers: snapshotHeaders(outcome.snapshot),
      },
    );
  }

  return apiResponse(
    { ok: true, pass: outcome.pass, snapshot: outcome.snapshot },
    { headers: snapshotHeaders(outcome.snapshot) },
  );
}

// ---------------------------------------------------------------------------
// POST /api/free/chat-run  (validate pass, stream the Groq reply as text)
// ---------------------------------------------------------------------------

export async function handleFreeChatRun(request: Request): Promise<Response> {
  const config = serverQuotaConfig();
  if (!config.hostedChat) {
    return apiResponse(
      { ok: false, error: "Free hosted chat is not available on this deployment." },
      { status: 503 },
    );
  }
  const body = await parseJson(request);
  if (body === undefined) {
    return apiResponse({ ok: false, error: "Invalid JSON body." }, { status: 400 });
  }
  const parsed = hostedChatRunSchema.safeParse(body);
  if (!parsed.success) {
    return apiResponse({ ok: false, error: "Invalid free chat request." }, { status: 400 });
  }
  const valid = await validateDesktopRunPass("chat", parsed.data.pass, request);
  if (!valid) {
    return apiResponse(
      { ok: false, error: "This free run expired before it was sent. Please send your message again." },
      { status: 403 },
    );
  }
  // Single-use pass: blocks replaying one paid run and blocks refunding it
  // after a reply was streamed.
  if (!(await claimRunPass("chat", valid.nonce))) {
    return apiResponse(
      { ok: false, error: "This free run was already used. Send your message again to start a new run." },
      { status: 403 },
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  let refunded = false;
  let produced = false;

  const refund = async () => {
    if (refunded || produced) return null;
    refunded = true;
    return refundDesktopRun("chat", request, valid.nonce);
  };
  // `valid` is bound to the request IP + nonce by validateDesktopRunPass; the
  // pass itself is never trusted from the body without that check.

  const fail = async (message: string, status: number) => {
    clearTimeout(timer);
    const snapshot = await refund();
    return apiResponse(
      { ok: false, error: message },
      { status, headers: snapshotHeaders(snapshot) },
    );
  };

  try {
    const root = groqBaseUrl();
    const messages = [{ role: "system", content: CHAT_SYSTEM_PROMPT }, ...parsed.data.messages];
    let upstream: Response | undefined;
    let lastError = "Free chat failed";

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        upstream = await fetch(`${root}/chat/completions`, {
          method: "POST",
          signal: controller.signal,
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${config.groqKey}`,
          },
          body: JSON.stringify({
            model: config.freeChatModel,
            temperature: 0.4,
            max_completion_tokens: chatMaxTokens(),
            messages,
            stream: true,
          }),
        });
      } catch (err) {
        lastError = err instanceof Error ? err.message : "Free chat failed";
        if (attempt === 0) {
          await sleep(350);
          continue;
        }
        return await fail(readableError(lastError), 502);
      }
      if (upstream.ok) break;
      const json = (await upstream.json().catch(() => ({}))) as unknown;
      lastError = upstreamError(json) || `Upstream ${upstream.status}`;
      const retryable =
        upstream.status === 429 || upstream.status >= 500 || isParseFailure(lastError, json);
      if (!retryable || attempt === 1) {
        return await fail(readableError(lastError), upstream.status === 429 ? 429 : 502);
      }
      await sleep(350);
    }
    if (!upstream || !upstream.ok) {
      return await fail(readableError(lastError), 502);
    }

    const upstreamType = upstream.headers.get("content-type") || "";
    if (upstreamType.includes("application/json")) {
      const json = await upstream.json().catch(() => null);
      const text = json ? extractText(json) : "";
      clearTimeout(timer);
      if (!text) {
        const snapshot = await refund();
        return apiResponse(
          { ok: false, error: "The free model returned an empty response. Your run was refunded." },
          { status: 502, headers: snapshotHeaders(snapshot) },
        );
      }
      produced = true;
      return textResponse(text);
    }
    if (!upstream.body) {
      return await fail("Free chat returned no response body.", 502);
    }

    const reader = upstream.body.getReader();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(streamController) {
        let buffer = "";
        const emit = (line: string) => {
          const text = extractSseText(line);
          if (!text) return;
          produced = true;
          streamController.enqueue(encoder.encode(text));
        };
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) emit(line.trim());
          }
          buffer += decoder.decode();
          if (buffer.trim()) emit(buffer.trim());
          if (!produced) {
            const snapshot = await refund();
            streamController.enqueue(
              encoder.encode(
                snapshot
                  ? "The free model returned an empty response. Your run was refunded."
                  : "The free model returned an empty response.",
              ),
            );
          }
        } catch {
          if (!produced) {
            await refund();
            streamController.enqueue(
              encoder.encode("Free chat was interrupted. Your run was not counted."),
            );
          } else {
            streamController.enqueue(
              encoder.encode("\n\nThe response was interrupted before it finished."),
            );
          }
        } finally {
          clearTimeout(timer);
          try {
            reader.releaseLock();
          } catch {
            /* already released */
          }
          try {
            streamController.close();
          } catch {
            /* stream already closed */
          }
        }
      },
      async cancel() {
        controller.abort();
        await refund();
      },
    });
    return textResponse(stream);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Free chat failed";
    return await fail(readableError(message), 500);
  }
}

// ---------------------------------------------------------------------------
// POST /api/free/refund
// ---------------------------------------------------------------------------

const refundSchema = z.object({
  kind: z.enum(["anonymize", "chat"]),
  pass: z.string().min(20).max(4000),
});

export async function handleFreeRefund(request: Request): Promise<Response> {
  const body = await parseJson(request);
  if (body === undefined) {
    return apiResponse({ ok: false, error: "Invalid JSON body." }, { status: 400 });
  }
  const parsed = refundSchema.safeParse(body);
  if (!parsed.success) {
    return apiResponse({ ok: false, error: "Invalid refund request." }, { status: 400 });
  }
  const valid = await validateDesktopRunPass(parsed.data.kind, parsed.data.pass, request);
  if (!valid) {
    return apiResponse({ ok: false, snapshot: null });
  }
  // Only refund an unclaimed pass (the run never reached the server); if the
  // run already used it, the server-side failure path handles the refund.
  if (!(await claimRunPass(parsed.data.kind, valid.nonce))) {
    return apiResponse({ ok: false, snapshot: null });
  }
  const snapshot = await refundDesktopRun(parsed.data.kind, request, valid.nonce);
  return apiResponse(
    { ok: Boolean(snapshot), snapshot },
    { headers: snapshotHeaders(snapshot) },
  );
}
