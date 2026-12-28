// Pure quota logic shared by the server, the browser and the unit tests.
//
// The hosted web demo gives every visitor 3 anonymizations + 3 chat messages
// per UTC day. Identity is an anonymous signed httpOnly device cookie, backed
// by a per-IP ceiling so clearing cookies does not grant unlimited runs.
// Nothing in this file touches the network or any runtime-specific API.

export type QuotaKind = "anonymize" | "chat";

export const QUOTA_KINDS: readonly QuotaKind[] = ["anonymize", "chat"];

/** Free hosted runs per visitor per kind, per UTC day. */
export const FREE_PER_DAY: Record<QuotaKind, number> = {
  anonymize: 3,
  chat: 3,
};

/** Devices (cookies) one IP may use per kind per day. */
export const IP_DEVICE_CAP = 4;

/** Lifetime of a server-issued run pass, in milliseconds. */
export const PASS_TTL_MS = 15 * 60 * 1000;

export const DEVICE_COOKIE = "kryptos_device";
export const DEVICE_COOKIE_MAX_AGE = 400 * 24 * 60 * 60;

export const QUOTA_HEADERS = {
  hosted: "x-kryptos-quota-hosted",
  anonymizeRemaining: "x-kryptos-quota-anonymize-remaining",
  chatRemaining: "x-kryptos-quota-chat-remaining",
  resetAt: "x-kryptos-quota-reset-at",
} as const;

export type QuotaBucket = {
  used: number;
  remaining: number;
  limit: number;
};

export type QuotaSnapshot = {
  /** True when the server has a free-tier provider key configured. */
  hosted: boolean;
  /** UTC day the counters belong to (YYYY-MM-DD). */
  day: string;
  /** ISO instant when the counters reset (next UTC midnight). */
  resetAt: string;
  anonymize: QuotaBucket;
  chat: QuotaBucket;
};

export type QuotaDenyReason = "device" | "ip";

export type ConsumeResult = {
  allowed: boolean;
  used: number;
  remaining: number;
  reason?: QuotaDenyReason;
  /** Top-level IP-limited usage count; exposed for debugging/tests. */
  ipUsed?: number;
};

export type DeviceToken = { v: 1; id: string; iat: number };

export type RunPass = {
  v: 1;
  sub: string;
  kind: QuotaKind;
  day: string;
  nonce: string;
  exp: number;
};

export function isQuotaKind(value: unknown): value is QuotaKind {
  return value === "anonymize" || value === "chat";
}

export function utcDay(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function nextUtcMidnight(nowMs: number = Date.now()): Date {
  const d = new Date(nowMs);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
}

export function nextResetIso(nowMs: number = Date.now()): string {
  return nextUtcMidnight(nowMs).toISOString();
}

export function secondsUntilReset(nowMs: number = Date.now()): number {
  return Math.max(1, Math.ceil((nextUtcMidnight(nowMs).getTime() - nowMs) / 1000));
}

/** Key TTL: long enough to outlive the UTC day boundary plus clock skew. */
export function keyTtlSeconds(nowMs: number = Date.now()): number {
  return secondsUntilReset(nowMs) + 120;
}

export function makeBucket(used: number, limit: number): QuotaBucket {
  const safeUsed = Number.isFinite(used) ? Math.max(0, Math.floor(used)) : 0;
  return {
    used: safeUsed,
    remaining: Math.max(0, limit - safeUsed),
    limit,
  };
}

/** Effective remaining = the tighter of the per-device and per-IP budgets. */
export function effectiveRemaining(
  deviceUsed: number,
  ipUsed: number,
  limit: number,
  ipLimit: number,
): number {
  return Math.max(
    0,
    Math.min(limit - Math.max(0, deviceUsed), ipLimit - Math.max(0, ipUsed)),
  );
}

export function snapshotFrom(input: {
  hosted: boolean;
  nowMs?: number;
  limit?: number;
  ipLimit?: number;
  anonymize: { deviceUsed: number; ipUsed: number };
  chat: { deviceUsed: number; ipUsed: number };
}): QuotaSnapshot {
  const nowMs = input.nowMs ?? Date.now();
  const limit = input.limit ?? FREE_PER_DAY.anonymize;
  const ipLimit = input.ipLimit ?? IP_DEVICE_CAP * FREE_PER_DAY.anonymize;
  const bucket = (kind: QuotaKind): QuotaBucket => {
    const { deviceUsed, ipUsed } = input[kind];
    const remaining = effectiveRemaining(deviceUsed, ipUsed, limit, ipLimit);
    return {
      used: Math.max(0, Math.floor(deviceUsed)),
      remaining,
      limit,
    };
  };
  return {
    hosted: input.hosted,
    day: utcDay(nowMs),
    resetAt: nextResetIso(nowMs),
    anonymize: bucket("anonymize"),
    chat: bucket("chat"),
  };
}

export function emptySnapshot(hosted: boolean, nowMs: number = Date.now()): QuotaSnapshot {
  return snapshotFrom({
    hosted,
    nowMs,
    anonymize: { deviceUsed: 0, ipUsed: 0 },
    chat: { deviceUsed: 0, ipUsed: 0 },
  });
}

// ---------------------------------------------------------------------------
// Cookies / IPs
// ---------------------------------------------------------------------------

export function normalizeIp(raw: string | null | undefined): string {
  let ip = (raw ?? "").trim().replace(/^"|"$/g, "");
  if (!ip) return "unknown";
  // "1.2.3.4:5678" or "[2001:db8::1]:443"
  if (ip.startsWith("[")) {
    const end = ip.indexOf("]");
    if (end > 0) ip = ip.slice(1, end);
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(ip)) {
    ip = ip.slice(0, ip.lastIndexOf(":"));
  }
  if (ip.toLowerCase().startsWith("::ffff:")) ip = ip.slice(7);
  return ip.toLowerCase() || "unknown";
}

/** First address in an X-Forwarded-For chain (the client as seen by the edge). */
export function firstForwardedIp(header: string | null | undefined): string {
  if (!header) return "unknown";
  const first = header.split(",")[0] ?? "";
  return normalizeIp(first);
}

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function b64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function b64urlDecode(value: string): Uint8Array | null {
  try {
    const padded =
      value.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - (value.length % 4)) % 4);
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export async function hmacSha256(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return b64urlEncode(new Uint8Array(signature));
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function signToken(payload: object, secret: string): Promise<string> {
  const body = b64urlEncode(encoder.encode(JSON.stringify(payload)));
  const signature = await hmacSha256(secret, body);
  return `${body}.${signature}`;
}

export async function verifyToken<T>(token: string | null | undefined, secret: string): Promise<T | null> {
  if (!token) return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const body = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  if (!body || !signature) return null;
  const expected = await hmacSha256(secret, body);
  if (!constantTimeEqual(signature, expected)) return null;
  const bytes = b64urlDecode(body);
  if (!bytes) return null;
  try {
    return JSON.parse(decoder.decode(bytes)) as T;
  } catch {
    return null;
  }
}

/** Hash the client IP with the server secret; the raw IP is never stored. */
export async function hashIp(ip: string, secret: string): Promise<string> {
  return (await hmacSha256(secret, `ip:${normalizeIp(ip)}`)).slice(0, 32);
}

export function isDeviceToken(value: unknown): value is DeviceToken {
  if (!value || typeof value !== "object") return false;
  const token = value as Partial<DeviceToken>;
  return (
    token.v === 1 &&
    typeof token.id === "string" &&
    token.id.length >= 8 &&
    token.id.length <= 64 &&
    typeof token.iat === "number" &&
    Number.isFinite(token.iat)
  );
}

export function newDeviceToken(nowMs: number = Date.now()): DeviceToken {
  return { v: 1, id: crypto.randomUUID(), iat: nowMs };
}

export function validateRunPass(
  value: unknown,
  expected: { deviceId: string; kind: QuotaKind; day: string; nowMs: number },
): RunPass | null {
  if (!value || typeof value !== "object") return null;
  const pass = value as Partial<RunPass>;
  if (pass.v !== 1) return null;
  if (typeof pass.sub !== "string" || pass.sub !== expected.deviceId) return null;
  if (pass.kind !== expected.kind) return null;
  if (typeof pass.day !== "string" || pass.day !== expected.day) return null;
  if (typeof pass.nonce !== "string" || pass.nonce.length < 8 || pass.nonce.length > 80) return null;
  if (typeof pass.exp !== "number" || !Number.isFinite(pass.exp) || pass.exp <= expected.nowMs) {
    return null;
  }
  return pass as RunPass;
}

// ---------------------------------------------------------------------------
// Redis keys
// ---------------------------------------------------------------------------

export function quotaKeys(input: {
  day: string;
  kind: QuotaKind;
  deviceId: string;
  ipHash: string;
  nonce?: string;
}) {
  const base = `kq:${input.day}:${input.kind}`;
  return {
    device: `${base}:dev:${input.deviceId}`,
    ip: `${base}:ip:${input.ipHash}`,
    refund: input.nonce ? `${base}:refund:${input.nonce}` : "",
  };
}

// ---------------------------------------------------------------------------
// Snapshot headers (returned on raw relay responses)
// ---------------------------------------------------------------------------

export function snapshotHeaders(
  snapshot: QuotaSnapshot | null | undefined,
  extra?: Record<string, string>,
): Record<string, string> {
  if (!snapshot) return { ...(extra ?? {}) };
  return {
    ...(extra ?? {}),
    [QUOTA_HEADERS.hosted]: snapshot.hosted ? "1" : "0",
    [QUOTA_HEADERS.anonymizeRemaining]: String(snapshot.anonymize.remaining),
    [QUOTA_HEADERS.chatRemaining]: String(snapshot.chat.remaining),
    [QUOTA_HEADERS.resetAt]: snapshot.resetAt,
  };
}

/** Merge quota headers from a relay response into a cached snapshot. */
export function applyQuotaHeaders(
  snapshot: QuotaSnapshot | null,
  headers: Pick<Headers, "get">,
): QuotaSnapshot | null {
  const hosted = headers.get(QUOTA_HEADERS.hosted);
  if (!snapshot || hosted !== "1") return snapshot;
  const readRemaining = (name: string, fallback: QuotaBucket): QuotaBucket => {
    const raw = headers.get(name);
    if (raw === null) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value)) return fallback;
    const limit = fallback.limit;
    const remaining = Math.max(0, Math.min(limit, Math.floor(value)));
    return { used: limit - remaining, remaining, limit };
  };
  const resetAt = headers.get(QUOTA_HEADERS.resetAt) || snapshot.resetAt;
  return {
    hosted: true,
    day: snapshot.day,
    resetAt,
    anonymize: readRemaining(QUOTA_HEADERS.anonymizeRemaining, snapshot.anonymize),
    chat: readRemaining(QUOTA_HEADERS.chatRemaining, snapshot.chat),
  };
}

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

export function formatResetIn(resetAtIso: string, nowMs: number = Date.now()): string {
  const target = Date.parse(resetAtIso);
  if (!Number.isFinite(target)) return "soon";
  const minutes = Math.max(1, Math.ceil((target - nowMs) / 60000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

export function kindLabel(kind: QuotaKind): string {
  return kind === "anonymize" ? "anonymizations" : "chat messages";
}

export type QuotaScope = "web" | "desktop";

export function quotaDeniedMessage(
  kind: QuotaKind,
  reason: "device" | "ip",
  scope: QuotaScope = "web",
): string {
  if (scope === "desktop") {
    if (reason === "ip") {
      return "The free daily limit was reached for your network. Add your own API key or connect a local model in Settings for unlimited chat.";
    }
    return `You've used all ${FREE_PER_DAY[kind]} free ${kindLabel(kind)} for today. Add your own API key or connect a local model in Settings for unlimited chat.`;
  }
  if (reason === "ip") {
    return "The free daily limit was reached for your network. Install Kryptos Local for unlimited runs.";
  }
  return `You've used all ${FREE_PER_DAY[kind]} free ${kindLabel(kind)} for today. Install Kryptos Local for unlimited runs.`;
}

export function quotaErrorMessage(
  kind: QuotaKind,
  reason: "device" | "ip" | "unavailable",
  scope: QuotaScope = "web",
): string {
  if (reason === "unavailable") {
    return scope === "desktop"
      ? "The free hosted tier is temporarily unavailable. Try again shortly, or add your own API key in Settings."
      : "The free tier is temporarily unavailable. Try again shortly, or install Kryptos Local.";
  }
  return quotaDeniedMessage(kind, reason, scope);
}
