// Request-scoped quota helpers used by the hosted relay (server only).
//
// Identity = signed httpOnly device cookie + hashed IP fallback. The cookie is
// anonymous (a random UUID, no personal data) and is only ever read through
// the HMAC-signed token; the IP is stored as an HMAC hash and never raw.

import { getCookie, getRequestHeaders, setCookie } from "@tanstack/react-start/server";
import {
  DEVICE_COOKIE,
  DEVICE_COOKIE_MAX_AGE,
  FREE_PER_DAY,
  PASS_TTL_MS,
  firstForwardedIp,
  hashIp,
  isDeviceToken,
  newDeviceToken,
  normalizeIp,
  signToken,
  snapshotFrom,
  utcDay,
  validateRunPass,
  verifyToken,
  type DeviceToken,
  type QuotaKind,
  type QuotaScope,
  type QuotaSnapshot,
  type RunPass,
} from "@/lib/quota-core";
import { createQuotaStore, limitsFor, type QuotaIdentity, type QuotaStore } from "@/lib/quota-store";

export type ServerQuotaConfig = {
  redisUrl: string;
  redisToken: string;
  secret: string;
  /** Server-held Groq key powering the free hosted chat + detection. */
  groqKey: string;
  freeChatModel: string;
  freeDetectModel: string;
  /** Hosted free chat enabled (needs a Groq key and not explicitly disabled). */
  hostedChat: boolean;
  /** Hosted free anonymize enabled (needs a Groq key and not explicitly disabled). */
  hostedDetect: boolean;
};

function envValue(name: string): string {
  return (process.env[name] ?? "").trim();
}

export function serverQuotaConfig(): ServerQuotaConfig {
  const groqKey = envValue("GROQ_API_KEY") || envValue("KRYPTOS_GROQ_KEY");
  return {
    redisUrl: envValue("UPSTASH_REDIS_REST_URL") || envValue("KV_REST_API_URL"),
    redisToken: envValue("UPSTASH_REDIS_REST_TOKEN") || envValue("KV_REST_API_TOKEN"),
    secret: envValue("QUOTA_SECRET"),
    groqKey,
    freeChatModel: envValue("KRYPTOS_FREE_CHAT_MODEL") || "llama-3.3-70b-versatile",
    freeDetectModel: envValue("KRYPTOS_FREE_DETECT_MODEL") || "llama-3.3-70b-versatile",
    hostedChat: envValue("KRYPTOS_HOSTED_CHAT") !== "0" && groqKey.length >= 8,
    hostedDetect: envValue("KRYPTOS_HOSTED_DETECT") !== "0" && groqKey.length >= 8,
  };
}

// ---------------------------------------------------------------------------
// Configuration singletons
// ---------------------------------------------------------------------------

let ephemeralSecret = "";
let warnedSecret = false;
let cachedStore: { key: string; store: QuotaStore } | null = null;

function signingSecret(config: ServerQuotaConfig = serverQuotaConfig()): string {
  if (config.secret.length >= 16) return config.secret;
  if (!warnedSecret) {
    warnedSecret = true;
    if (process.env.NODE_ENV === "production" && config.redisUrl) {
      console.warn(
        "[kryptos] QUOTA_SECRET is missing or shorter than 16 chars. Set it in Vercel so " +
          "device cookies stay valid across serverless instances.",
      );
    }
  }
  // Without a configured secret, cookies only live for this process lifetime.
  ephemeralSecret ||= `ephemeral-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  return ephemeralSecret;
}

export function quotaStore(config: ServerQuotaConfig = serverQuotaConfig()): QuotaStore {
  const key = `${config.redisUrl}|${config.redisToken ? "token" : ""}`;
  if (!cachedStore || cachedStore.key !== key) {
    cachedStore = {
      key,
      store: createQuotaStore({ url: config.redisUrl, token: config.redisToken }),
    };
  }
  return cachedStore.store;
}

/** Test hook: drop the cached store and ephemeral secret. */
export function resetQuotaServerState() {
  cachedStore = null;
  ephemeralSecret = "";
  warnedSecret = false;
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

function ipFromHeaders(headers: Pick<Headers, "get">): string {
  // Vercel's edge overwrites x-vercel-forwarded-for with the real client IP.
  const edge =
    headers.get("x-vercel-forwarded-for") ||
    headers.get("cf-connecting-ip") ||
    headers.get("x-real-ip");
  if (edge) return normalizeIp(edge);
  return firstForwardedIp(headers.get("x-forwarded-for"));
}

function requestIp(): string {
  return ipFromHeaders(getRequestHeaders());
}

export type ResolvedIdentity = {
  identity: QuotaIdentity;
  isNewDevice: boolean;
};

/**
 * Desktop free tier is IP-only (no cookie jar): the signed-in device id is
 * derived from the same hashed IP and both budgets are the daily allowance, so
 * one network gets 3 free hosted chats per UTC day shared by all its installs.
 */
async function desktopQuotaIdentity(request: Request): Promise<QuotaIdentity> {
  const config = serverQuotaConfig();
  const ipHash = await hashIp(`desktop:${ipFromHeaders(request.headers)}`, signingSecret(config));
  return { deviceId: `desktop-ip:${ipHash}`, ipHash };
}

function limitsForScope(kind: QuotaKind, scope: QuotaScope): { limit: number; ipLimit: number } {
  if (scope === "desktop") {
    return { limit: FREE_PER_DAY[kind], ipLimit: FREE_PER_DAY[kind] };
  }
  return limitsFor(kind);
}

export async function resolveQuotaIdentity(): Promise<ResolvedIdentity> {
  const config = serverQuotaConfig();
  const secret = signingSecret(config);
  const ipHash = await hashIp(requestIp(), secret);
  const rawCookie = getCookie(DEVICE_COOKIE);
  const existing = await verifyToken<DeviceToken>(rawCookie, secret);
  if (isDeviceToken(existing)) {
    return { identity: { deviceId: existing.id, ipHash }, isNewDevice: false };
  }
  const token = newDeviceToken();
  const signed = await signToken(token, secret);
  setCookie(DEVICE_COOKIE, signed, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: DEVICE_COOKIE_MAX_AGE,
  });
  return { identity: { deviceId: token.id, ipHash }, isNewDevice: true };
}

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

async function snapshotFor(
  identity: QuotaIdentity,
  config: ServerQuotaConfig,
  nowMs: number,
  scope: QuotaScope = "web",
): Promise<QuotaSnapshot> {
  const store = quotaStore(config);
  const [anonymize, chat] = await Promise.all([
    store.status("anonymize", identity, limitsForScope("anonymize", scope), nowMs),
    store.status("chat", identity, limitsForScope("chat", scope), nowMs),
  ]);
  return snapshotFrom({
    hosted: scope === "desktop" ? config.hostedChat : config.hostedChat || config.hostedDetect,
    nowMs,
    ...(scope === "desktop"
      ? { limit: FREE_PER_DAY.anonymize, ipLimit: FREE_PER_DAY.anonymize }
      : {}),
    anonymize: { deviceUsed: anonymize.used, ipUsed: anonymize.ipUsed },
    chat: { deviceUsed: chat.used, ipUsed: chat.ipUsed },
  });
}

/** Current quota for the caller. Throws when the backing store is unreachable. */
export async function currentQuotaSnapshot(): Promise<QuotaSnapshot> {
  const config = serverQuotaConfig();
  const { identity } = await resolveQuotaIdentity();
  return snapshotFor(identity, config, Date.now());
}

/** Quota snapshot for the desktop app: identity is the hashed client IP only. */
export async function desktopQuotaSnapshot(request: Request): Promise<QuotaSnapshot> {
  const config = serverQuotaConfig();
  const identity = await desktopQuotaIdentity(request);
  return snapshotFor(identity, config, Date.now(), "desktop");
}

// ---------------------------------------------------------------------------
// Consume / validate / refund
// ---------------------------------------------------------------------------

export type ConsumeOutcome =
  | { allowed: true; pass: string; nonce: string; identity: QuotaIdentity; snapshot: QuotaSnapshot }
  | {
      allowed: false;
      reason: "device" | "ip" | "unavailable";
      snapshot: QuotaSnapshot | null;
      error?: string;
    };

/**
 * Spend one hosted run for the caller and mint a short-lived pass that the
 * relay handler will validate before doing the actual provider call. The
 * increment is immediate (atomic); failed runs are refunded via `refundRun`.
 */
export async function consumeFreeRun(kind: QuotaKind): Promise<ConsumeOutcome> {
  const config = serverQuotaConfig();
  const store = quotaStore(config);
  const { identity } = await resolveQuotaIdentity();
  const nowMs = Date.now();
  const limits = limitsFor(kind);
  let result;
  try {
    result = await store.consume(kind, identity, limits, nowMs);
  } catch (err) {
    console.error("[kryptos] quota store unavailable:", err);
    return {
      allowed: false,
      reason: "unavailable",
      snapshot: null,
      error: "The free tier is temporarily unavailable. Try again shortly, or install Kryptos Local.",
    };
  }
  // Read both counters back so the client sees the post-consume state.
  let snapshot: QuotaSnapshot | null = null;
  try {
    snapshot = await snapshotFor(identity, config, nowMs);
  } catch {
    /* fall back to the consume result below */
  }
  const fallbackSnapshot = (): QuotaSnapshot =>
    snapshotFrom({
      hosted: config.hostedChat || config.hostedDetect,
      nowMs,
      anonymize:
        kind === "anonymize"
          ? { deviceUsed: result.used, ipUsed: result.ipUsed ?? 0 }
          : { deviceUsed: 0, ipUsed: 0 },
      chat:
        kind === "chat"
          ? { deviceUsed: result.used, ipUsed: result.ipUsed ?? 0 }
          : { deviceUsed: 0, ipUsed: 0 },
    });
  if (!result.allowed) {
    return {
      allowed: false,
      reason: result.reason === "ip" ? "ip" : "device",
      snapshot: snapshot ?? fallbackSnapshot(),
    };
  }
  const nonce = crypto.randomUUID();
  const pass: RunPass = {
    v: 1,
    sub: identity.deviceId,
    kind,
    day: utcDay(nowMs),
    nonce,
    exp: nowMs + PASS_TTL_MS,
  };
  const token = await signToken(pass, signingSecret(config));
  return { allowed: true, pass: token, nonce, identity, snapshot: snapshot ?? fallbackSnapshot() };
}

/**
 * Spend one hosted run for the desktop app. Identity is the hashed client IP
 * (no device cookie): both the device and IP buckets use the daily allowance,
 * so a network gets 3 free runs per kind per UTC day across all installs.
 * The returned signed pass is exchanged for the actual provider call via
 * `validateDesktopRunPass` and can be refunded once if that call fails.
 */
export async function consumeDesktopFreeRun(
  kind: QuotaKind,
  request: Request,
): Promise<ConsumeOutcome> {
  const config = serverQuotaConfig();
  const store = quotaStore(config);
  const identity = await desktopQuotaIdentity(request);
  const nowMs = Date.now();
  const limits = limitsForScope(kind, "desktop");
  let result;
  try {
    result = await store.consume(kind, identity, limits, nowMs);
  } catch (err) {
    console.error("[kryptos] quota store unavailable:", err);
    return {
      allowed: false,
      reason: "unavailable",
      snapshot: null,
      error: "The free tier is temporarily unavailable. Try again shortly.",
    };
  }
  let snapshot: QuotaSnapshot | null = null;
  try {
    snapshot = await snapshotFor(identity, config, nowMs, "desktop");
  } catch {
    /* fall back to the consume result below */
  }
  const fallbackSnapshot = (): QuotaSnapshot =>
    snapshotFrom({
      hosted: config.hostedChat,
      nowMs,
      limit: FREE_PER_DAY.anonymize,
      ipLimit: FREE_PER_DAY.anonymize,
      anonymize:
        kind === "anonymize"
          ? { deviceUsed: result.used, ipUsed: result.ipUsed ?? 0 }
          : { deviceUsed: 0, ipUsed: 0 },
      chat:
        kind === "chat"
          ? { deviceUsed: result.used, ipUsed: result.ipUsed ?? 0 }
          : { deviceUsed: 0, ipUsed: 0 },
    });
  if (!result.allowed) {
    // Desktop identity is the network, so a denial is always network-wide.
    return {
      allowed: false,
      reason: "ip",
      snapshot: snapshot ?? fallbackSnapshot(),
    };
  }
  const nonce = crypto.randomUUID();
  const pass: RunPass = {
    v: 1,
    sub: identity.deviceId,
    kind,
    day: utcDay(nowMs),
    nonce,
    exp: nowMs + PASS_TTL_MS,
  };
  const token = await signToken(pass, signingSecret(config));
  return {
    allowed: true,
    pass: token,
    nonce,
    identity,
    snapshot: snapshot ?? fallbackSnapshot(),
  };
}

/** Verify a desktop run pass is signed, fresh, bound to this kind and IP. */
export async function validateDesktopRunPass(
  kind: QuotaKind,
  token: string | null | undefined,
  request: Request,
): Promise<ValidPass | null> {
  const config = serverQuotaConfig();
  const decoded = await verifyToken<RunPass>(token, signingSecret(config));
  if (!decoded) return null;
  const identity = await desktopQuotaIdentity(request);
  const nowMs = Date.now();
  const pass = validateRunPass(decoded, {
    deviceId: identity.deviceId,
    kind,
    day: utcDay(nowMs),
    nowMs,
  });
  return pass ? { identity, nonce: pass.nonce } : null;
}

/** Give a desktop free run back after a failed provider call. */
export async function refundDesktopRun(
  kind: QuotaKind,
  request: Request,
  nonce: string,
): Promise<QuotaSnapshot | null> {
  const config = serverQuotaConfig();
  const store = quotaStore(config);
  const identity = await desktopQuotaIdentity(request);
  const nowMs = Date.now();
  try {
    await store.refund(kind, identity, limitsForScope(kind, "desktop"), nowMs, nonce);
    return await snapshotFor(identity, config, nowMs, "desktop");
  } catch (err) {
    console.error("[kryptos] quota refund failed:", err);
    return null;
  }
}

export type ValidPass = {
  identity: QuotaIdentity;
  nonce: string;
};

/**
 * Burn a run pass on first use. Returns false when the pass was already used
 * (or refunded), so it cannot replay a run or be refunded after producing.
 */
export async function claimRunPass(kind: QuotaKind, nonce: string): Promise<boolean> {
  try {
    const config = serverQuotaConfig();
    return await quotaStore(config).claimPass(kind, nonce, Date.now());
  } catch (err) {
    console.error("[kryptos] quota pass claim failed:", err);
    return false;
  }
}

/** Verify a run pass is signed, fresh, for this device and this kind. */
export async function validateRunPassToken(
  kind: QuotaKind,
  token: string | null | undefined,
): Promise<ValidPass | null> {
  const config = serverQuotaConfig();
  const decoded = await verifyToken<RunPass>(token, signingSecret(config));
  if (!decoded) return null;
  const { identity } = await resolveQuotaIdentity();
  const nowMs = Date.now();
  const pass = validateRunPass(decoded, {
    deviceId: identity.deviceId,
    kind,
    day: utcDay(nowMs),
    nowMs,
  });
  return pass ? { identity, nonce: pass.nonce } : null;
}

/** Give a spent run back after a failed hosted call (idempotent per nonce). */
export async function refundRun(kind: QuotaKind, valid: ValidPass): Promise<QuotaSnapshot | null> {
  const config = serverQuotaConfig();
  const store = quotaStore(config);
  const nowMs = Date.now();
  try {
    await store.refund(kind, valid.identity, limitsFor(kind), nowMs, valid.nonce);
    return await snapshotFor(valid.identity, config, nowMs);
  } catch (err) {
    console.error("[kryptos] quota refund failed:", err);
    return null;
  }
}
