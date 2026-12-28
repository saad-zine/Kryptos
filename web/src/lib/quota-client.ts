// Browser-side free-tier state: remaining runs, hosted capabilities and the
// "limit reached" modal. The server is the source of truth; this store only
// caches the last snapshot and mirrors the quota headers on relay responses.

import { create } from "zustand";
import {
  applyQuotaHeaders,
  emptySnapshot,
  type QuotaKind,
  type QuotaSnapshot,
} from "@/lib/quota-core";
import { relayQuota, type HostedCapabilities } from "@/lib/relay-hosted";

export type LimitModalState = {
  kind: QuotaKind;
  reason: "device" | "ip" | "unavailable";
};

type QuotaClientState = {
  ready: boolean;
  loading: boolean;
  capabilities: HostedCapabilities;
  snapshot: QuotaSnapshot | null;
  error: string;
  modal: LimitModalState | null;
  refresh: () => Promise<void>;
  applySnapshot: (snapshot: QuotaSnapshot | null) => void;
  applyHeaders: (headers: Headers) => void;
  openLimit: (kind: QuotaKind, reason?: LimitModalState["reason"]) => void;
  closeLimit: () => void;
};

let refreshInFlight: Promise<void> | null = null;

export const useQuotaStore = create<QuotaClientState>((set) => ({
  ready: false,
  loading: false,
  capabilities: { hostedChat: false, hostedDetect: false, chatModelLabel: "" },
  snapshot: null,
  error: "",
  modal: null,

  refresh: async () => {
    if (refreshInFlight) return refreshInFlight;
    set({ loading: true });
    refreshInFlight = (async () => {
      try {
        const info = await relayQuota();
        set((state) => ({
          ready: true,
          loading: false,
          capabilities: {
            hostedChat: info.hostedChat,
            hostedDetect: info.hostedDetect,
            chatModelLabel: info.chatModelLabel,
          },
          snapshot:
            info.snapshot ??
            state.snapshot ??
            emptySnapshot(info.hostedChat || info.hostedDetect),
          error: info.error ?? "",
        }));
      } catch (err) {
        set({
          ready: true,
          loading: false,
          error: err instanceof Error ? err.message : "Could not load the free tier status.",
        });
      } finally {
        refreshInFlight = null;
      }
    })();
    return refreshInFlight;
  },

  applySnapshot: (snapshot) => {
    if (snapshot) set({ snapshot });
  },

  applyHeaders: (headers) => {
    set((state) => {
      if (!state.snapshot) return state;
      const next = applyQuotaHeaders(state.snapshot, headers);
      return next ? { snapshot: next } : state;
    });
  },

  openLimit: (kind, reason = "device") => set({ modal: { kind, reason } }),

  closeLimit: () => set({ modal: null }),
}));

/** Cached capability helpers that never throw outside the store. */
export function hostedCapabilities(): HostedCapabilities {
  return useQuotaStore.getState().capabilities;
}

export function quotaSnapshot(): QuotaSnapshot | null {
  return useQuotaStore.getState().snapshot;
}

/** Remaining runs for a kind, or null while the snapshot is not loaded yet. */
export function remainingRuns(kind: QuotaKind): number | null {
  const snapshot = quotaSnapshot();
  if (!snapshot) return null;
  return snapshot[kind].remaining;
}
