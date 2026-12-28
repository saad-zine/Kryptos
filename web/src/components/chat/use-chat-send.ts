// Chat send pipeline.
//
// When anonymization is active the user sees the layers a message passes
// through before the provider is called: read → detect (fine-tuned model) →
// tokenize → send → scan the reply. The stages are driven from here so the UI
// can render them like a thinking indicator.

import type { Dispatch, SetStateAction } from "react";
import type { ComposerPayload } from "@/components/composer";
import { restore, type Hit } from "@/lib/anonymize";
import { configuredGroq, detectAndMask, type MaskResult } from "@/lib/detect";
import { scanReply } from "@/lib/leak";
import type { ChatStage } from "@/lib/stages";
import { buildWire } from "@/lib/chat-wire";
import { IS_DESKTOP } from "@/lib/desktop";
import { relayChat } from "@/lib/relay";
import { HOSTED_CHAT_MAX_MESSAGES } from "@/lib/relay-provider";
import {
  relayHostedChat,
  relayHostedChatRun,
  relayHostedRefund,
  type HostedChatSession,
} from "@/lib/relay-hosted";
import { useQuotaStore } from "@/lib/quota-client";
import { useVault, type ChatAttachment, type ChatMessage, type Thread } from "@/lib/store";
import { pumpStream } from "./chat-stream";

type SendSession = {
  thread: Thread | undefined;
  incognito: boolean;
  ephemeral: ChatMessage[];
  pendingMessages: ChatMessage[];
  autoAnonymizeUpcoming: boolean;
  busy: boolean;
  setEphemeral: Dispatch<SetStateAction<ChatMessage[]>>;
  setPendingMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string>>;
  setStreamingId: Dispatch<SetStateAction<string | null>>;
  setStages: Dispatch<SetStateAction<ChatStage[]>>;
};

export function useChatSend(session: SendSession) {
  const { thread, incognito, ephemeral, pendingMessages, autoAnonymizeUpcoming, busy } = session;
  const { setEphemeral, setPendingMessages, setBusy, setError, setStreamingId, setStages } = session;
  const pushMessage = useVault((s) => s.pushMessage);
  const createThread = useVault((s) => s.createThread);
  const remember = useVault((s) => s.remember);
  const updateMessage = useVault((s) => s.updateMessage);
  const record = useVault((s) => s.record);
  const apiKey = useVault((s) => s.apiKey);
  const provider = useVault((s) => s.provider);
  const model = useVault((s) => s.model);
  const baseUrl = useVault((s) => s.baseUrl);
  const restoreReplies = useVault((s) => s.restoreReplies);
  const groqEnabled = useVault((s) => s.anonymizeGroqEnabled);
  const groqKey = useVault((s) => s.anonymizeGroqKey);
  const groqModel = useVault((s) => s.anonymizeGroqModel);
  const groqOnlySetting = useVault((s) => s.anonymizeGroqOnly);
  const groqConfig = configuredGroq(groqEnabled, groqKey, groqModel);
  const groqReady = groqConfig !== null;
  const groqOnly = groqEnabled && groqOnlySetting;

  /** Detect with the configured detector(s), then mask. Pure LLM skips rules and local. */
  async function maskText(
    source: string,
    prior: Hit[],
    strict: boolean,
    threshold: number,
  ): Promise<MaskResult> {
    return detectAndMask(source, prior, {
      strict,
      threshold,
      groq: groqConfig,
      groqOnly,
    });
  }

  function patchStage(id: string, patch: Partial<ChatStage>) {
    setStages((prev) => prev.map((stage) => (stage.id === id ? { ...stage, ...patch } : stage)));
  }

  async function send(draft: ComposerPayload) {
    const state = useVault.getState();
    const prompt = draft.text.trim();
    if ((!prompt && draft.attachments.length === 0) || busy) return;
    const activeThread = thread;
    setError("");

    const isAnonymizeActive = draft.anonymize || autoAnonymizeUpcoming;
    const maskPrompt =
      isAnonymizeActive && (state.anonymizeScope === "both" || state.anonymizeScope === "text");
    const maskFiles =
      isAnonymizeActive && (state.anonymizeScope === "both" || state.anonymizeScope === "file");
    const freeMode = apiKey.trim().length < 8;
    const freeHosted = freeMode && useQuotaStore.getState().capabilities.hostedChat;

    setStages(
      isAnonymizeActive
        ? [{ id: "read", label: "Reading input", state: "run" }]
        : [],
    );

    const chars = prompt.length + draft.attachments.reduce((sum, file) => sum + file.text.length, 0);
    patchStage("read", {
      state: "done",
      detail: `${chars.toLocaleString()} chars${draft.attachments.length ? ` · ${draft.attachments.length} file${draft.attachments.length === 1 ? "" : "s"}` : ""}`,
    });

    let promptMasked = prompt;
    let promptHits: Hit[] = [];
    let promptEntities = 0;
    let promptOnline = false;
    let usedPreview = false;

    // Attachments reviewed in the composer already carry stable tokens. Feed
    // them into the prompt pass so both sides share the same token map.
    const previewHits: Hit[] = [];
    if (maskFiles) {
      for (const file of draft.attachments) {
        for (const hit of file.hits ?? []) {
          if (previewHits.some((h) => h.token === hit.token && h.value === hit.value)) continue;
          previewHits.push(hit);
        }
      }
    }

    if (isAnonymizeActive) {
      setStages((prev) => [
        ...prev,
        {
          id: "detect",
          label: groqOnly
            ? "Scanning PII with Groq (pure LLM)"
            : groqReady
              ? "Scanning PII with Groq"
              : freeHosted
                ? "Scanning PII with built-in rules"
                : "Scanning PII with the fine-tuned model",
          state: "run",
        },
      ]);
    }

    if (maskPrompt && prompt) {
      let outcome: MaskResult;
      try {
        outcome = await maskText(
          prompt,
          [...state.ledger, ...previewHits],
          state.strict,
          state.threshold,
        );
      } catch (err) {
        setStages([]);
        setError(err instanceof Error ? err.message : "Could not anonymize that message.");
        return;
      }
      promptMasked = outcome.text;
      promptHits = outcome.hits.filter((h) => prompt.includes(h.value));
      promptEntities += outcome.entities;
      promptOnline = outcome.online;
    }

    const knownHits = [...state.ledger, ...previewHits, ...promptHits];
    const files: ChatAttachment[] = [];
    for (const file of draft.attachments) {
      if (!maskFiles) {
        files.push({ name: file.name, size: file.size, content: file.text });
        continue;
      }
      if (file.masked !== undefined) {
        const hits = file.hits ?? [];
        files.push({
          name: file.name,
          size: file.size,
          content: file.text,
          masked: file.masked,
          hits,
        });
        for (const hit of hits) {
          if (knownHits.some((h) => h.token === hit.token && h.value === hit.value)) continue;
          knownHits.push(hit);
        }
        promptEntities += hits.length;
        usedPreview = true;
        continue;
      }
      let outcome: MaskResult;
      try {
        outcome = await maskText(file.text, knownHits, state.strict, state.threshold);
      } catch (err) {
        setStages([]);
        setError(err instanceof Error ? err.message : "Could not anonymize that message.");
        return;
      }
      const hits = outcome.hits.filter((h) => file.text.includes(h.value));
      for (const hit of hits) {
        if (knownHits.some((h) => h.token === hit.token && h.value === hit.value)) continue;
        knownHits.push(hit);
      }
      promptEntities += outcome.entities;
      promptOnline = promptOnline || outcome.online;
      files.push({
        name: file.name,
        size: file.size,
        content: file.text,
        masked: outcome.text,
        hits,
      });
    }

    if (isAnonymizeActive) {
      patchStage("detect", {
        state: "done",
        detail: usedPreview
          ? `${promptEntities} ${promptEntities === 1 ? "entity" : "entities"} · reviewed preview`
          : promptOnline
            ? `${promptEntities} ${promptEntities === 1 ? "entity" : "entities"} found`
            : freeHosted
              ? `${promptEntities} ${promptEntities === 1 ? "entity" : "entities"} · built-in rules (free web chat)`
              : "service offline · regex fallback",
      });
    }

    const allHits = [...promptHits, ...files.flatMap((file) => file.hits ?? [])];
    const fresh = allHits.filter(
      (hit, index) =>
        !state.ledger.some((prior) => prior.token === hit.token && prior.value === hit.value) &&
        allHits.findIndex((h) => h.token === hit.token && h.value === hit.value) === index,
    );

    if (isAnonymizeActive) {
      setStages((prev) => [
        ...prev,
        {
          id: "tokenize",
          label: "Replacing values with fakes",
          state: "done",
          detail: `${allHits.length} ${allHits.length === 1 ? "surrogate" : "surrogates"}`,
        },
      ]);
    }

    const seed = prompt || files[0]?.name || "";
    const userMsg: ChatMessage = {
      id: Math.random().toString(36).slice(2, 10),
      role: "user",
      content: prompt,
      masked: promptMasked,
      hits: allHits,
      attachments: files.length > 0 ? files : undefined,
    };
    const history = (
      incognito
        ? [...ephemeral, userMsg]
        : activeThread
          ? [...activeThread.messages, userMsg]
          : [...pendingMessages, userMsg]
    ).filter((message) => !message.held);

    function noteActivity() {
      record(
        {
          kind: "chat",
          title: seed.replace(/\s+/g, " ").slice(0, 48) || "Attached file",
          entities: allHits.length,
        },
        fresh.length,
      );
    }

    function deliverHeld(held: ChatMessage) {
      if (incognito) {
        setEphemeral((prev) => [...prev, held]);
      } else if (activeThread) {
        pushMessage(activeThread.id, held);
      } else {
        createThread([userMsg, held], isAnonymizeActive);
        setPendingMessages([]);
      }
    }

    if (incognito) {
      setEphemeral((prev) => [...prev, userMsg]);
    } else if (activeThread) {
      pushMessage(activeThread.id, userMsg);
      remember(allHits);
      noteActivity();
    } else {
      setPendingMessages([userMsg]);
    }

    if (freeMode) {
      const quota = useQuotaStore.getState();
      const hosted = quota.capabilities.hostedChat;
      const snapshot = quota.snapshot;
      if (!hosted) {
        setStages([]);
        deliverHeld({
          id: Math.random().toString(36).slice(2, 10),
          role: "assistant",
          held: true,
          content: IS_DESKTOP
            ? "Nothing was sent. The free hosted chat tier isn't available right now. Add your own API key in Settings to chat — only the anonymized transcript is sent to your provider."
            : "Nothing was sent. Add a key and this anonymized transcript is the only text your model will receive.",
        });
        return;
      }
      if (snapshot && snapshot.chat.remaining <= 0) {
        setStages([]);
        quota.openLimit("chat", "device");
        deliverHeld({
          id: Math.random().toString(36).slice(2, 10),
          role: "assistant",
          held: true,
          content: IS_DESKTOP
            ? "Nothing was sent — you've used today's free hosted chat messages. Add your own API key or connect a local model in Settings for unlimited chat."
            : "Nothing was sent — you've used today's free chat messages. Get Kryptos Local for unlimited chat, or add your own API key in Settings.",
        });
        return;
      }
    }

    setBusy(true);
    let targetThreadId = activeThread?.id;

    /** Attach leak report + the hits the reply actually used, for green marks. */
    function decorateReply(raw: string, reply: ChatMessage): ChatMessage {
      const merged = [...state.ledger, ...allHits];
      const report = scanReply(raw, merged);
      return {
        ...reply,
        hits: report.known.length ? report.known : undefined,
        leaks: report,
      };
    }

    const freeLabel = useQuotaStore.getState().capabilities.chatModelLabel || "the free model";
    if (isAnonymizeActive) {
      setStages((prev) => [
        ...prev,
        { id: "send", label: `Sending to ${freeMode ? freeLabel : model}`, state: "run" },
      ]);
    }

    try {
      let response: Response;
      if (freeMode) {
        const quota = useQuotaStore.getState();
        let wire = buildWire(history, "groq").slice(-HOSTED_CHAT_MAX_MESSAGES);
        while (wire.length > 1 && wire[0]?.role !== "user") wire = wire.slice(1);
        const charge = await relayHostedChat({ data: { messages: wire } });
        quota.applyHeaders(charge.headers);
        const startBody = (await charge.json().catch(() => ({}))) as Partial<HostedChatSession> & {
          ok?: boolean;
          error?: string;
          reason?: "device" | "ip" | "unavailable";
        };
        if (!charge.ok || !startBody.ok || !startBody.pass) {
          setStages([]);
          if (charge.status === 429 || startBody.reason === "unavailable") {
            useQuotaStore.getState().openLimit("chat", startBody.reason ?? "device");
          }
          deliverHeld({
            id: Math.random().toString(36).slice(2, 10),
            role: "assistant",
            content: startBody.error || `Free chat failed (${charge.status})`,
            held: true,
          });
          return;
        }
        if (startBody.snapshot) quota.applySnapshot(startBody.snapshot);
        patchStage("send", { state: "done" });
        try {
          response = await relayHostedChatRun({ data: { pass: startBody.pass, messages: wire } });
        } catch (err) {
          // The run never reached the server (network drop): hand the run back.
          try {
            const refunded = await relayHostedRefund({
              data: { kind: "chat", pass: startBody.pass },
            });
            if (refunded.snapshot) useQuotaStore.getState().applySnapshot(refunded.snapshot);
          } catch {
            /* best effort; the pass expires on its own */
          }
          throw err;
        }
        useQuotaStore.getState().applyHeaders(response.headers);
      } else {
        response = await relayChat({
          data: {
            provider,
            apiKey: apiKey.trim(),
            model,
            baseUrl: baseUrl || "https://api.openai.com/v1",
            messages: buildWire(history, provider),
          },
        });
        patchStage("send", { state: "done" });
      }
      if (!response.ok) {
        const errorBody = (await response.json().catch(() => ({}))) as {
          error?: string;
        };
        if (freeMode) void useQuotaStore.getState().refresh();
        setStages([]);
        deliverHeld({
          id: Math.random().toString(36).slice(2, 10),
          role: "assistant",
          content: errorBody.error || `Upstream ${response.status}`,
          held: true,
        });
      } else {
        const contentType = response.headers.get("content-type") || "";
        if (contentType.includes("application/json")) {
          const json = (await response.json().catch(() => ({}))) as {
            ok?: boolean;
            text?: string;
            error?: string;
          };
          if (json.ok === false) {
            setStages([]);
            deliverHeld({
              id: Math.random().toString(36).slice(2, 10),
              role: "assistant",
              content: json.error || "Request failed",
              held: true,
            });
          } else {
            const raw = json.text || "";
            const scan = scanReply(raw, [...state.ledger, ...allHits]);
            if (isAnonymizeActive) {
              patchStage("send", { state: "done" });
              setStages((prev) => [
                ...prev,
                {
                  id: "scan",
                  label: "Scanning reply for private values",
                  state: "done",
                  detail: `${scan.known.length} protected · ${scan.invented.length} invented`,
                },
              ]);
            }
            const shown = restoreReplies ? restore(raw, [...state.ledger, ...allHits]) : raw;
            const reply = decorateReply(
              raw,
              {
                id: Math.random().toString(36).slice(2, 10),
                role: "assistant",
                content: shown,
                masked: raw,
              },
            );
            if (incognito) {
              setEphemeral((prev) => [...prev, reply]);
            } else if (activeThread) {
              pushMessage(activeThread.id, reply);
            } else {
              createThread([userMsg, reply], isAnonymizeActive);
              setPendingMessages([]);
              remember(allHits);
              noteActivity();
            }
            setStages([]);
          }
        } else {
          const streamId = Math.random().toString(36).slice(2, 10);
          const placeholder: ChatMessage = {
            id: streamId,
            role: "assistant",
            content: "",
            masked: "",
          };
          if (incognito) {
            setEphemeral((prev) => [...prev, placeholder]);
          } else if (activeThread) {
            pushMessage(activeThread.id, placeholder);
          } else {
            setPendingMessages([userMsg, placeholder]);
          }
          setStreamingId(streamId);
          setStages([]);

          try {
            const raw = await pumpStream({
              response,
              ledger: [...state.ledger, ...allHits],
              restoreReplies,
              onFrame: (patch) => {
                if (incognito) {
                  setEphemeral((prev) =>
                    prev.map((m) => (m.id === streamId ? { ...m, ...patch } : m)),
                  );
                } else if (targetThreadId) {
                  updateMessage(targetThreadId, streamId, patch);
                } else {
                  targetThreadId = createThread(
                    [userMsg, { ...placeholder, ...patch }],
                    isAnonymizeActive,
                  );
                  setPendingMessages([]);
                  remember(allHits);
                  noteActivity();
                }
              },
            });
            const scan = scanReply(raw, [...state.ledger, ...allHits]);
            const extra = {
              hits: scan.known.length ? scan.known : undefined,
              leaks: scan,
            };
            if (incognito) {
              setEphemeral((prev) =>
                prev.map((m) => (m.id === streamId ? { ...m, ...extra } : m)),
              );
            } else if (targetThreadId) {
              updateMessage(targetThreadId, streamId, extra);
            }
          } finally {
            setStreamingId(null);
          }
        }
      }
    } finally {
      setBusy(false);
      setStages((prev) => (prev.some((s) => s.state === "run") ? [] : prev));
    }
  }

  return send;
}
