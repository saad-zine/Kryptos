// Free hosted tier: metered chat + PII detection powered by a server-held
// Groq key. Nothing here ever returns that key or the visitor's raw IP.
//
// Protocol (all same-origin TanStack Start server functions):
//   1. Caller asks relayQuota for remaining runs and capabilities.
//   2. Start fn (relayHostedChat / relayHostedDetect) atomically spends one
//      run and returns either a raw error Response (with quota headers) or a
//      raw Response carrying a short-lived signed pass.
//   3. Run fn (relayHostedChatRun) validates the pass and performs the call.
//      With no pass it can still stream for a BYOK-free request if the caller
//      spent a run itself; we always use the pass so aborted tabs cannot be
//      replayed. Failed or empty runs are refunded idempotently.

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { isParseFailure, readableError, upstreamError } from "@/lib/relay-errors";
import {
  hostedChatRunSchema,
  hostedChatSchema,
  hostedDetectSchema,
} from "@/lib/relay-provider";
import {
  CHAT_SYSTEM_PROMPT,
  PLAIN_TEXT,
  callGroqDetect,
  groqBaseUrl,
  raw,
  rawError,
  sleep,
  type GroqEntity,
} from "@/lib/relay-shared";
import { extractSseText, extractText } from "@/lib/relay-stream";
import {
  quotaErrorMessage,
  snapshotHeaders,
  type QuotaKind,
  type QuotaSnapshot,
} from "@/lib/quota-core";
import {
  claimRunPass,
  consumeFreeRun,
  currentQuotaSnapshot,
  refundRun,
  serverQuotaConfig,
  validateRunPassToken,
  type ValidPass,
} from "@/lib/quota-server";

export type HostedCapabilities = {
  hostedChat: boolean;
  hostedDetect: boolean;
  /** Model label shown in the chat pipeline ("Free · llama-3.3-70b-versatile"). */
  chatModelLabel: string;
};

export type QuotaInfo = HostedCapabilities & {
  snapshot: QuotaSnapshot | null;
  error?: string;
};

function rawQuotaDenied(
  kind: QuotaKind,
  reason: "device" | "ip" | "unavailable",
  snapshot: QuotaSnapshot | null,
): Response {
  return raw(
    JSON.stringify({ ok: false, error: quotaErrorMessage(kind, reason), reason }),
    {
      status: reason === "unavailable" ? 503 : 429,
      headers: { "content-type": "application/json", ...snapshotHeaders(snapshot) },
    },
  );
}

function chatMaxTokens(): number {
  const raw = Number(process.env.KRYPTOS_FREE_CHAT_MAX_TOKENS);
  if (Number.isFinite(raw) && raw >= 128) return Math.min(2048, Math.floor(raw));
  return 1024;
}

// ---------------------------------------------------------------------------
// Quota snapshot
// ---------------------------------------------------------------------------

export const relayQuota = createServerFn({ method: "POST" }).handler(
  async (): Promise<QuotaInfo> => {
    const config = serverQuotaConfig();
    const capabilities: HostedCapabilities = {
      hostedChat: config.hostedChat,
      hostedDetect: config.hostedDetect,
      chatModelLabel: config.hostedChat ? `Free · ${config.freeChatModel}` : "",
    };
    try {
      const snapshot = await currentQuotaSnapshot();
      return { ...capabilities, snapshot };
    } catch (err) {
      console.error("[kryptos] quota snapshot failed:", err);
      return {
        ...capabilities,
        snapshot: null,
        error: "Could not read your free-tier usage right now.",
      };
    }
  },
);

// ---------------------------------------------------------------------------
// Free chat
// ---------------------------------------------------------------------------

type HostedChatStart = { ok: true; pass: string; snapshot: QuotaSnapshot };

export const relayHostedChat = createServerFn({ method: "POST" })
  .validator(hostedChatSchema)
  .handler(async ({ data }): Promise<Response> => {
    const config = serverQuotaConfig();
    if (!config.hostedChat) {
      return rawError("Free hosted chat is not available on this deployment.", 503);
    }
    const outcome = await consumeFreeRun("chat");
    if (!outcome.allowed) {
      return rawQuotaDenied("chat", outcome.reason, outcome.snapshot);
    }
    // The run itself streams from relayHostedChatRun using this pass. We keep
    // the validated message snapshot untouched on the server; the client only
    // needs the pass and its updated counters.
    void data;
    const payload: HostedChatStart = {
      ok: true,
      pass: outcome.pass,
      snapshot: outcome.snapshot,
    };
    return raw(JSON.stringify(payload), {
      headers: {
        "content-type": "application/json",
        ...snapshotHeaders(outcome.snapshot),
      },
    });
  });

/** Handshake used only to type-check the start payload shape on the client. */
export type HostedChatSession = HostedChatStart;

export const relayHostedChatRun = createServerFn({ method: "POST" })
  .validator(hostedChatRunSchema)
  .handler(async ({ data }): Promise<Response> => {
    const config = serverQuotaConfig();
    if (!config.hostedChat) {
      return rawError("Free hosted chat is not available on this deployment.", 503);
    }
    const valid = await validateRunPassToken("chat", data.pass);
    if (!valid) {
      return rawError("This free run expired before it was sent. Please send your message again.", 403);
    }
    if (!(await claimRunPass("chat", valid.nonce))) {
      return rawError("This free run was already used. Send your message again to start a new run.", 403);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);
    let refunded = false;
    let produced = false;

    const refund = async (): Promise<QuotaSnapshot | null> => {
      if (refunded || produced) return null;
      refunded = true;
      return refundRun("chat", valid);
    };

    const fail = async (message: string, status: number): Promise<Response> => {
      clearTimeout(timer);
      const snapshot = await refund();
      return rawError(message, status, snapshotHeaders(snapshot));
    };

    try {
      const root = groqBaseUrl();
      const messages = [{ role: "system", content: CHAT_SYSTEM_PROMPT }, ...data.messages];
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
          const message = err instanceof Error ? err.message : "Free chat failed";
          lastError = message;
          if (attempt === 0) {
            await sleep(350);
            continue;
          }
          return await fail(readableError(message), 502);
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
          return rawError(
            "The free model returned an empty response. Your run was refunded.",
            502,
            snapshotHeaders(snapshot),
          );
        }
        produced = true;
        return raw(text, PLAIN_TEXT);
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

      return raw(stream, PLAIN_TEXT);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Free chat failed";
      return await fail(readableError(message), 500);
    }
  });

// ---------------------------------------------------------------------------
// Free hosted detection (Anonymize tab)
// ---------------------------------------------------------------------------

export type HostedDetectOk = {
  ok: true;
  snapshot: QuotaSnapshot;
  results: GroqEntity[][];
};

export const relayHostedDetect = createServerFn({ method: "POST" })
  .validator(hostedDetectSchema)
  .handler(async ({ data }): Promise<Response> => {
    const config = serverQuotaConfig();
    if (!config.hostedDetect) {
      return rawError("Free hosted anonymization is not available on this deployment.", 503);
    }
    const outcome = await consumeFreeRun("anonymize");
    if (!outcome.allowed) {
      return rawQuotaDenied("anonymize", outcome.reason, outcome.snapshot);
    }
    const valid: ValidPass = { identity: outcome.identity, nonce: outcome.nonce };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);
    try {
      const results: GroqEntity[][] = [];
      for (const chunk of data.chunks) {
        const first = await callDetectWithRetry(config.groqKey, config.freeDetectModel, chunk, controller.signal);
        if (!first.ok) {
          clearTimeout(timer);
          const snapshot = await refundRun("anonymize", valid);
          return rawError(first.error, 502, snapshotHeaders(snapshot ?? outcome.snapshot));
        }
        results.push(first.entities);
      }
      clearTimeout(timer);
      const payload: HostedDetectOk = {
        ok: true,
        snapshot: outcome.snapshot,
        results,
      };
      return raw(JSON.stringify(payload), {
        headers: {
          "content-type": "application/json",
          ...snapshotHeaders(outcome.snapshot),
        },
      });
    } catch (err) {
      clearTimeout(timer);
      const message = err instanceof Error ? err.message : "Hosted detection failed";
      const snapshot = await refundRun("anonymize", valid);
      return rawError(readableError(message), 502, snapshotHeaders(snapshot ?? outcome.snapshot));
    }
  });

const refundSchema = z.object({
  kind: z.enum(["anonymize", "chat"]),
  pass: z.string().min(20).max(4000),
});

/** Client-side safety net: give a run back if the caller could not reach the run fn. */
export const relayHostedRefund = createServerFn({ method: "POST" })
  .validator(refundSchema)
  .handler(async ({ data }): Promise<{ ok: boolean; snapshot: QuotaSnapshot | null }> => {
    const valid = await validateRunPassToken(data.kind, data.pass);
    if (!valid) return { ok: false, snapshot: null };
    // Only refund an unclaimed pass (the run never reached the server); a run
    // that already started refunds itself on failure.
    if (!(await claimRunPass(data.kind, valid.nonce))) return { ok: false, snapshot: null };
    const snapshot = await refundRun(data.kind, valid);
    return { ok: Boolean(snapshot), snapshot };
  });

async function callDetectWithRetry(
  apiKey: string,
  model: string,
  text: string,
  signal: AbortSignal,
): Promise<{ ok: true; entities: GroqEntity[] } | { ok: false; error: string }> {
  let lastError = "Groq detection failed";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await callGroqDetect(apiKey, model, text, signal);
    if (result.ok) return result;
    lastError = result.error;
    const retryable = /unexpected detection payload|parse|harmony|failed/i.test(result.error) || result.status >= 500;
    if (!retryable) break;
    await sleep(300);
  }
  return { ok: false, error: lastError };
}
