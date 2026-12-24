import { create } from "zustand";
import { persist } from "zustand/middleware";
import { suppressionKey, type EntityKind, type Hit } from "@/lib/anonymize";
import {
  addSuppressed,
  removeSuppressed,
  sanitizeSuppressed,
  type SuppressedValue,
} from "@/lib/feedback";
import {
  addGlossaryEntry,
  removeGlossaryEntry,
  sanitizeGlossary,
  type GlossaryEntry,
} from "@/lib/glossary";
import { dedupeLedger, mergeLedger } from "@/lib/ledger";
import type { LeakReport } from "@/lib/leak";
import { providerInfo, type Provider } from "@/lib/models";
import { NAV_ORDER_DEFAULT, type NavKey } from "@/lib/nav";

export type { Provider } from "@/lib/models";

export type AnonymizeScope = "both" | "file" | "text";

export type KeySettings = {
  provider: Provider;
  apiKey: string;
  model: string;
  baseUrl: string;
  restoreReplies: boolean;
  anonymizeScope: AnonymizeScope;
  anonymizeShortcut: string;
  keepDocumentOriginals: boolean;
  historyRetentionDays: number;
};

export type ProviderConfig = {
  apiKey: string;
  model: string;
  baseUrl: string;
};

export type Attachment = {
  id: string;
  name: string;
  size: number;
  text: string;
  /** Original file (for preview and history). Stored only in memory. */
  file?: File;
  /** Blob URL for preview (for pasted images without File). */
  previewUrl?: string;
  /** Original image for attachments that can be face-redacted in the preview. */
  imageFile?: File;
  /** Full tokenized text before any per-value toggles. */
  allMasked?: string;
  /** Every detected replacement, including the ones toggled off. */
  allHits?: Hit[];
  /** Text the model would receive after the current toggles. */
  masked?: string;
  /** Replacements still enabled; disabled values stay in clear. */
  hits?: Hit[];
  /** Tokens the user switched off in the preview. */
  disabled?: string[];
  /** Preview lifecycle for the document. */
  preview?: "scanning" | "ready" | "error";
  previewError?: string;
  /** Image-only: whether detected faces should be blurred. */
  blurFaces?: boolean;
};

export type ChatAttachment = {
  name: string;
  size: number;
  content: string;
  masked?: string;
  hits?: Hit[];
};

export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  masked?: string;
  hits?: Hit[];
  leaks?: LeakReport;
  attachments?: ChatAttachment[];
  held?: boolean;
  at?: number;
};

export type Thread = {
  id: string;
  title: string;
  updatedAt: number;
  messages: ChatMessage[];
  autoAnonymize?: boolean;
};

export type Activity = {
  id: string;
  kind: "chat" | "document";
  title: string;
  entities: number;
  at: number;
};

type State = {
  provider: Provider;
  apiKey: string;
  model: string;
  baseUrl: string;
  providerKeys: Partial<Record<Provider, ProviderConfig>>;
  restoreReplies: boolean;
  anonymizeScope: AnonymizeScope;
  anonymizeShortcut: string;
  /** Optional Groq detector for the Anonymize tab and chat attachments. */
  anonymizeGroqKey: string;
  anonymizeGroqModel: string;
  anonymizeGroqEnabled: boolean;
  /** Pure-LLM mode: use Groq only, skipping the local model, rules and glossary. */
  anonymizeGroqOnly: boolean;
  navOrder: NavKey[];
  strict: boolean;
  threshold: number;
  /** Keep original files/text in local document history instead of only anonymized output. */
  keepDocumentOriginals: boolean;
  /** Days to retain history documents; 0 means keep until manually deleted. */
  historyRetentionDays: number;
  threads: Thread[];
  activeId: string;
  newSessionAutoAnonymize: boolean;
  documents: number;
  entities: number;
  messagesRouted: number;
  activity: Activity[];
  ledger: Hit[];
  /** Local custom terms that are always masked before the model runs. */
  glossary: GlossaryEntry[];
  /** Values the reviewer kept in clear; suppressed on future local scans. */
  suppressed: SuppressedValue[];
  saveKey: (settings: KeySettings) => void;
  saveProviderKey: (provider: Provider, config: ProviderConfig) => void;
  activateProvider: (provider: Provider) => void;
  renameThread: (id: string, title: string) => void;
  deleteThread: (id: string) => void;
  setProvider: (p: Provider) => void;
  setApiKey: (k: string) => void;
  setModel: (m: string) => void;
  setBaseUrl: (u: string) => void;
  setRestoreReplies: (v: boolean) => void;
  setAnonymizeScope: (v: AnonymizeScope) => void;
  setAnonymizeShortcut: (v: string) => void;
  setAnonymizeGroqKey: (v: string) => void;
  setAnonymizeGroqModel: (v: string) => void;
  setAnonymizeGroqEnabled: (v: boolean) => void;
  setAnonymizeGroqOnly: (v: boolean) => void;
  setNavOrder: (v: NavKey[]) => void;
  setStrict: (v: boolean) => void;
  setThreshold: (v: number) => void;
  newThread: () => void;
  startNewSession: () => void;
  createThread: (messages: ChatMessage[], autoAnonymize?: boolean) => string;
  setAutoAnonymize: (threadId: string, autoAnonymize: boolean) => void;
  setNewSessionAutoAnonymize: (v: boolean) => void;
  clearThreads: () => void;
  selectThread: (id: string) => void;
  pushMessage: (threadId: string, message: ChatMessage) => void;
  updateMessage: (threadId: string, messageId: string, updates: Partial<ChatMessage>) => void;
  record: (entry: Omit<Activity, "id" | "at">, entityDelta: number, doc?: boolean) => void;
  remember: (hits: Hit[]) => void;
  clearLedger: () => void;
  addGlossaryTerm: (term: string, kind: EntityKind) => void;
  removeGlossaryTerm: (id: string) => void;
  suppressValue: (value: string, kind: EntityKind) => void;
  unsuppressValue: (value: string) => void;
  clearSuppressed: () => void;
};

function uid() {
  return Math.random().toString(36).slice(2, 10);
}

function uniqueTitle(base: string, threads: Thread[], excludeId?: string) {
  const clean = base.trim() || "New conversation";
  const taken = new Set(
    threads.filter((t) => t.id !== excludeId).map((t) => t.title.trim().toLowerCase()),
  );
  if (!taken.has(clean.toLowerCase())) return clean;
  let n = 2;
  while (taken.has(`${clean} ${n}`.toLowerCase())) n += 1;
  return `${clean} ${n}`;
}

// The app was called Nemo before the rename. Copy the saved vault once so
// threads, keys and the ledger survive, then let the new key take over.
if (typeof window !== "undefined") {
  try {
    if (localStorage.getItem("kryptos-vault") === null) {
      const legacy = localStorage.getItem("nemo-vault");
      if (legacy !== null) {
        localStorage.setItem("kryptos-vault", legacy);
        localStorage.removeItem("nemo-vault");
      }
    }
  } catch {
    /* storage blocked: start with the defaults */
  }
}

export const useVault = create<State>()(
  persist(
    (set) => ({
      provider: "openai",
      apiKey: "",
      model: "gpt-4o-mini",
      baseUrl: "https://api.openai.com/v1",
      providerKeys: {},
      restoreReplies: true,
      anonymizeScope: "both",
      anonymizeShortcut: "Ctrl+H",
      anonymizeGroqKey: "",
      anonymizeGroqModel: "llama-3.3-70b-versatile",
      anonymizeGroqEnabled: false,
      anonymizeGroqOnly: false,
      navOrder: NAV_ORDER_DEFAULT,
      strict: true,
      threshold: 0.5,
      keepDocumentOriginals: false,
      historyRetentionDays: 0,
      threads: [],
      activeId: "",
      newSessionAutoAnonymize: false,
      documents: 0,
      entities: 0,
      messagesRouted: 0,
      activity: [],
      ledger: [],
      glossary: [],
      suppressed: [],
      saveKey: (settings) => {
        const config = { apiKey: settings.apiKey.trim(), model: settings.model, baseUrl: settings.baseUrl };
        set((s) => ({
          ...settings,
          apiKey: config.apiKey,
          providerKeys: { ...s.providerKeys, [settings.provider]: config },
        }));
      },
      saveProviderKey: (provider, config) => {
        const clean = { apiKey: config.apiKey.trim(), model: config.model, baseUrl: config.baseUrl };
        set((s) => ({
          providerKeys: { ...s.providerKeys, [provider]: clean },
          ...(s.provider === provider ? { apiKey: clean.apiKey, model: clean.model, baseUrl: clean.baseUrl } : {}),
        }));
      },
      activateProvider: (provider) =>
        set((s) => {
          const cfg = s.providerKeys[provider];
          const info = providerInfo(provider);
          return {
            provider,
            apiKey: cfg?.apiKey ?? "",
            model: cfg?.model ?? info.models[0] ?? "",
            baseUrl: cfg?.baseUrl ?? info.baseUrl,
          };
        }),
      renameThread: (id, title) =>
        set((s) => ({
          threads: s.threads.map((t) =>
            t.id === id
              ? { ...t, title: uniqueTitle(title.trim() || t.title, s.threads, id) }
              : t,
          ),
        })),
      deleteThread: (id) =>
        set((s) => {
          const rest = s.threads.filter((t) => t.id !== id);
          if (rest.length === 0) {
            return { threads: [], activeId: "" };
          }
          return { threads: rest, activeId: s.activeId === id ? rest[0].id : s.activeId };
        }),
      setProvider: (provider) =>
        set((s) => {
          const cfg = s.providerKeys[provider];
          const info = providerInfo(provider);
          return {
            provider,
            apiKey: cfg?.apiKey ?? "",
            model: cfg?.model ?? info.models[0] ?? "",
            baseUrl: cfg?.baseUrl ?? info.baseUrl,
          };
        }),
      setApiKey: (apiKey) => set({ apiKey }),
      setModel: (model) => set({ model }),
      setBaseUrl: (baseUrl) => set({ baseUrl }),
      setRestoreReplies: (restoreReplies) => set({ restoreReplies }),
      setAnonymizeScope: (anonymizeScope) => set({ anonymizeScope }),
      setAnonymizeShortcut: (anonymizeShortcut) => set({ anonymizeShortcut }),
      setAnonymizeGroqKey: (anonymizeGroqKey) => set({ anonymizeGroqKey }),
      setAnonymizeGroqModel: (anonymizeGroqModel) => set({ anonymizeGroqModel }),
      setAnonymizeGroqEnabled: (anonymizeGroqEnabled) => set({ anonymizeGroqEnabled }),
      setAnonymizeGroqOnly: (anonymizeGroqOnly) => set({ anonymizeGroqOnly }),
      setNavOrder: (navOrder) => set({ navOrder }),
      setStrict: (strict) => set({ strict }),
      setThreshold: (threshold) => set({ threshold }),
      newThread: () =>
        set(() => ({
          activeId: "",
          newSessionAutoAnonymize: false,
        })),
      startNewSession: () =>
        set(() => ({
          activeId: "",
          newSessionAutoAnonymize: false,
        })),
      createThread: (messages, autoAnonymize) => {
        const id = uid();
        const seed = messages[0]?.content?.trim() || messages[0]?.attachments?.[0]?.name || "";
        const raw = seed.replace(/\s+/g, " ").slice(0, 42);
        set((s) => {
          const t: Thread = {
            id,
            title: uniqueTitle(raw || "New conversation", s.threads),
            updatedAt: Date.now(),
            messages,
            autoAnonymize: autoAnonymize ?? s.newSessionAutoAnonymize,
          };
          return {
            threads: [t, ...s.threads.filter((existing) => existing.messages.length > 0)].slice(0, 24),
            activeId: id,
            newSessionAutoAnonymize: false,
          };
        });
        return id;
      },
      setAutoAnonymize: (threadId, autoAnonymize) =>
        set((s) => ({
          threads: s.threads.map((t) => (t.id === threadId ? { ...t, autoAnonymize } : t)),
        })),
      setNewSessionAutoAnonymize: (newSessionAutoAnonymize) => set({ newSessionAutoAnonymize }),
      clearThreads: () =>
        set(() => ({
          threads: [],
          activeId: "",
          newSessionAutoAnonymize: false,
        })),
      selectThread: (id) => set({ activeId: id }),
      pushMessage: (threadId, message) =>
        set((s) => ({
          threads: s.threads.map((t) => {
            if (t.id !== threadId) return t;
            const seed = message.content.trim() || message.attachments?.[0]?.name || "";
            const raw = seed.replace(/\s+/g, " ").slice(0, 42);
            const title =
              t.messages.length === 0 && message.role === "user"
                ? uniqueTitle(raw || t.title, s.threads, t.id)
                : t.title;
            return {
              ...t,
              title,
              updatedAt: Date.now(),
              messages: [...t.messages, { ...message, at: message.at ?? Date.now() }],
            };
          }),
        })),
      updateMessage: (threadId: string, messageId: string, updates: Partial<ChatMessage>) =>
        set((s) => ({
          threads: s.threads.map((t) => {
            if (t.id !== threadId) return t;
            return {
              ...t,
              updatedAt: Date.now(),
              messages: t.messages.map((m) =>
                m.id === messageId ? { ...m, ...updates } : m
              ),
            };
          }),
        })),
      record: (entry, entityDelta, doc) =>
        set((s) => ({
          documents: s.documents + (doc ? 1 : 0),
          entities: s.entities + entityDelta,
          messagesRouted: s.messagesRouted + (entry.kind === "chat" ? 1 : 0),
          activity: [
            { ...entry, id: uid(), at: Date.now() },
            ...s.activity,
          ].slice(0, 500),
        })),
      remember: (hits) => set((s) => ({ ledger: mergeLedger(s.ledger, hits) })),
      clearLedger: () => set({ ledger: [] }),
      // "Always mask" and "kept in clear" are mutually exclusive for the same
      // value: the user's most recent choice wins in future scans.
      addGlossaryTerm: (term, kind) =>
        set((s) => ({
          glossary: addGlossaryEntry(s.glossary, term, kind),
          suppressed: removeSuppressed(s.suppressed, term),
        })),
      removeGlossaryTerm: (id) =>
        set((s) => ({ glossary: removeGlossaryEntry(s.glossary, id) })),
      suppressValue: (value, kind) => {
        const key = suppressionKey(value);
        return set((s) => ({
          suppressed: addSuppressed(s.suppressed, value, kind),
          glossary: s.glossary.filter(
            (entry) => suppressionKey(entry.term) !== key,
          ),
        }));
      },
      unsuppressValue: (value) =>
        set((s) => ({ suppressed: removeSuppressed(s.suppressed, value) })),
      clearSuppressed: () => set({ suppressed: [] }),
    }),
    {
      name: "kryptos-vault",
      merge: (persisted, current) => {
        const merged = { ...current, ...(persisted as Partial<State>) };
        if (Array.isArray(merged.threads)) {
          merged.threads = merged.threads
            .filter((t) => t && Array.isArray(t.messages) && t.messages.length > 0)
            .reduce<Thread[]>((acc, thread) => {
              const title = uniqueTitle(thread.title, acc);
              acc.push(title === thread.title ? thread : { ...thread, title });
              return acc;
            }, []);
        } else {
          merged.threads = [];
        }
        if (merged.activeId && !merged.threads.some((t) => t.id === merged.activeId)) {
          merged.activeId = merged.threads[0]?.id ?? "";
        }
        if (!merged.providerKeys || typeof merged.providerKeys !== "object") {
          merged.providerKeys = {};
        }
        if (merged.apiKey && merged.provider && !merged.providerKeys[merged.provider]) {
          merged.providerKeys = {
            ...merged.providerKeys,
            [merged.provider]: {
              apiKey: merged.apiKey,
              model: merged.model || "",
              baseUrl: merged.baseUrl || providerInfo(merged.provider).baseUrl,
            },
          };
        }
        merged.ledger = dedupeLedger(merged.ledger);
        merged.glossary = sanitizeGlossary(merged.glossary);
        merged.suppressed = sanitizeSuppressed(merged.suppressed);
        return merged;
      },
    },
  ),
);
