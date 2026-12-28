// Server-side quota counters.
//
// Production uses Upstash Redis over its REST API (also what Vercel KV exposes
// through KV_REST_API_URL / KV_REST_API_TOKEN). When Redis is not configured —
// local development, preview builds, unit tests — an in-memory counter scoped
// to globalThis keeps the free tier working without any cloud account.

import {
  FREE_PER_DAY,
  IP_DEVICE_CAP,
  effectiveRemaining,
  keyTtlSeconds,
  quotaKeys,
  utcDay,
  type ConsumeResult,
  type QuotaDenyReason,
  type QuotaKind,
} from "./quota-core.ts";

export type QuotaIdentity = {
  deviceId: string;
  ipHash: string;
};

export type QuotaLimits = {
  limit: number;
  ipLimit: number;
};

export type QuotaStatus = {
  used: number;
  remaining: number;
  ipUsed: number;
};

export type QuotaStore = {
  mode: "redis" | "memory";
  consume(
    kind: QuotaKind,
    identity: QuotaIdentity,
    limits: QuotaLimits,
    nowMs: number,
  ): Promise<ConsumeResult>;
  refund(
    kind: QuotaKind,
    identity: QuotaIdentity,
    limits: QuotaLimits,
    nowMs: number,
    nonce: string,
  ): Promise<void>;
  status(
    kind: QuotaKind,
    identity: QuotaIdentity,
    limits: QuotaLimits,
    nowMs: number,
  ): Promise<QuotaStatus>;
  /**
   * Claim a single-use run pass. Returns true only for the first caller, so a
   * pass cannot run twice or be refunded after it was used.
   */
  claimPass(kind: QuotaKind, nonce: string, nowMs: number): Promise<boolean>;
};

/** How long a claimed/refunded pass stays burned (longer than PASS_TTL_MS). */
const PASS_CLAIM_TTL_SECONDS = 60 * 60;

function passClaimKey(kind: QuotaKind, nonce: string, nowMs: number): string {
  return `kq:${utcDay(nowMs)}:${kind}:pass:${nonce}`;
}

export type RedisRestConfig = {
  url: string;
  token: string;
  fetchImpl?: typeof fetch;
};

export function limitsFor(kind: QuotaKind, ipDevices: number = IP_DEVICE_CAP): QuotaLimits {
  const limit = FREE_PER_DAY[kind];
  return { limit, ipLimit: limit * Math.max(1, Math.floor(ipDevices)) };
}

// Lua keeps increment + limit checks atomic across concurrent serverless
// invocations. Keys carry a TTL just past the UTC midnight reset.
export const CONSUME_SCRIPT = `
local dKey = KEYS[1]
local iKey = KEYS[2]
local dLimit = tonumber(ARGV[1])
local iLimit = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
local d = tonumber(redis.call('GET', dKey) or '0')
local i = tonumber(redis.call('GET', iKey) or '0')
if d >= dLimit then return {0, d, i, 'device'} end
if i >= iLimit then return {0, d, i, 'ip'} end
d = redis.call('INCR', dKey)
i = redis.call('INCR', iKey)
if d == 1 then redis.call('EXPIRE', dKey, ttl) end
if i == 1 then redis.call('EXPIRE', iKey, ttl) end
return {1, d, i, ''}
`.trim();

// Refund at most once per nonce (checked with SET NX-style guard) and never
// below zero, so failed hosted runs give the run back without double credit.
export const REFUND_SCRIPT = `
local nonceKey = KEYS[3]
local ttl = tonumber(ARGV[1])
if redis.call('EXISTS', nonceKey) == 1 then return {0, 0} end
redis.call('SET', nonceKey, '1', 'EX', ttl)
local function dec(key)
  local value = tonumber(redis.call('GET', key) or '0')
  if value > 0 then return redis.call('DECR', key) end
  return 0
end
local d = dec(KEYS[1])
local i = dec(KEYS[2])
return {d, i}
`.trim();

function denoReason(value: unknown): QuotaDenyReason | undefined {
  return value === "device" || value === "ip" ? value : undefined;
}

function trimUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

async function redisCommand(
  config: RedisRestConfig,
  command: (string | number)[],
): Promise<unknown> {
  const fetchImpl = config.fetchImpl ?? fetch;
  const res = await fetchImpl(trimUrl(config.url), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.token.trim()}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(command.map((part) => String(part))),
    cache: "no-store",
  });
  if (!res.ok) {
    throw new Error(`Quota store request failed (${res.status})`);
  }
  const json = (await res.json()) as { result?: unknown; error?: string };
  if (json.error) throw new Error(json.error);
  return json.result;
}

export function redisQuotaStore(config: RedisRestConfig): QuotaStore {
  return {
    mode: "redis",
    async consume(kind, identity, limits, nowMs) {
      const keys = quotaKeys({ day: utcDay(nowMs), kind, ...identity });
      const result = await redisCommand(config, [
        "EVAL",
        CONSUME_SCRIPT,
        2,
        keys.device,
        keys.ip,
        limits.limit,
        limits.ipLimit,
        keyTtlSeconds(nowMs),
      ]);
      const row = Array.isArray(result) ? result : [];
      const allowed = Number(row[0]) === 1;
      const deviceUsed = Number(row[1]) || 0;
      const ipUsed = Number(row[2]) || 0;
      return {
        allowed,
        used: deviceUsed,
        remaining: effectiveRemaining(deviceUsed, ipUsed, limits.limit, limits.ipLimit),
        reason: allowed ? undefined : (denoReason(row[3]) ?? "device"),
        ipUsed,
      };
    },
    async refund(kind, identity, _limits, nowMs, nonce) {
      const keys = quotaKeys({ day: utcDay(nowMs), kind, ...identity, nonce });
      // Keep the nonce guard for a bit longer than any run pass can live.
      const guardTtl = Math.max(24 * 60 * 60, keyTtlSeconds(nowMs));
      await redisCommand(config, [
        "EVAL",
        REFUND_SCRIPT,
        3,
        keys.device,
        keys.ip,
        keys.refund,
        guardTtl,
      ]);
    },
    async status(kind, identity, limits, nowMs) {
      const keys = quotaKeys({ day: utcDay(nowMs), kind, ...identity });
      const result = await redisCommand(config, ["MGET", keys.device, keys.ip]);
      const row = Array.isArray(result) ? result : [];
      const deviceUsed = Number(row[0]) || 0;
      const ipUsed = Number(row[1]) || 0;
      return {
        used: deviceUsed,
        remaining: effectiveRemaining(deviceUsed, ipUsed, limits.limit, limits.ipLimit),
        ipUsed,
      };
    },
    async claimPass(kind, nonce, nowMs) {
      const result = await redisCommand(config, [
        "SET",
        passClaimKey(kind, nonce, nowMs),
        "1",
        "NX",
        "EX",
        PASS_CLAIM_TTL_SECONDS,
      ]);
      return result === "OK";
    },
  };
}

// ---------------------------------------------------------------------------
// In-memory fallback (local dev / tests). Survives HMR through globalThis.
// ---------------------------------------------------------------------------

type MemoryEntry = { value: number; expiresAt: number };

type MemoryBackend = {
  counts: Map<string, MemoryEntry>;
  refunds: Map<string, number>;
};

const MEMORY_KEY = "__kryptosQuotaMemory";

function memoryBackend(): MemoryBackend {
  const host = globalThis as typeof globalThis & { [MEMORY_KEY]?: MemoryBackend };
  host[MEMORY_KEY] ??= { counts: new Map(), refunds: new Map() };
  return host[MEMORY_KEY];
}

export function resetMemoryQuotaStore() {
  const backend = memoryBackend();
  backend.counts.clear();
  backend.refunds.clear();
}

function memoryRead(backend: MemoryBackend, key: string, nowMs: number): number {
  const entry = backend.counts.get(key);
  if (!entry) return 0;
  if (entry.expiresAt <= nowMs) {
    backend.counts.delete(key);
    return 0;
  }
  return entry.value;
}

function memoryWrite(backend: MemoryBackend, key: string, value: number, expiresAt: number) {
  backend.counts.set(key, { value, expiresAt });
}

export function memoryQuotaStore(): QuotaStore {
  return {
    mode: "memory",
    async consume(kind, identity, limits, nowMs) {
      const backend = memoryBackend();
      const keys = quotaKeys({ day: utcDay(nowMs), kind, ...identity });
      const deviceUsed = memoryRead(backend, keys.device, nowMs);
      const ipUsed = memoryRead(backend, keys.ip, nowMs);
      const expiresAt = nowMs + keyTtlSeconds(nowMs) * 1000;
      if (deviceUsed >= limits.limit) {
        return {
          allowed: false,
          used: deviceUsed,
          remaining: effectiveRemaining(deviceUsed, ipUsed, limits.limit, limits.ipLimit),
          reason: "device",
          ipUsed,
        };
      }
      if (ipUsed >= limits.ipLimit) {
        return {
          allowed: false,
          used: deviceUsed,
          remaining: effectiveRemaining(deviceUsed, ipUsed, limits.limit, limits.ipLimit),
          reason: "ip",
          ipUsed,
        };
      }
      const nextDevice = deviceUsed + 1;
      const nextIp = ipUsed + 1;
      memoryWrite(backend, keys.device, nextDevice, expiresAt);
      memoryWrite(backend, keys.ip, nextIp, expiresAt);
      return {
        allowed: true,
        used: nextDevice,
        remaining: effectiveRemaining(nextDevice, nextIp, limits.limit, limits.ipLimit),
        ipUsed: nextIp,
      };
    },
    async refund(kind, identity, _limits, nowMs, nonce) {
      const backend = memoryBackend();
      const keys = quotaKeys({ day: utcDay(nowMs), kind, ...identity, nonce });
      const guard = backend.refunds.get(keys.refund);
      if (guard !== undefined && guard > nowMs) return;
      backend.refunds.set(keys.refund, nowMs + 24 * 60 * 60 * 1000);
      const expiresAt = nowMs + keyTtlSeconds(nowMs) * 1000;
      for (const key of [keys.device, keys.ip]) {
        const current = memoryRead(backend, key, nowMs);
        if (current > 0) memoryWrite(backend, key, current - 1, expiresAt);
      }
    },
    async status(kind, identity, limits, nowMs) {
      const backend = memoryBackend();
      const keys = quotaKeys({ day: utcDay(nowMs), kind, ...identity });
      const deviceUsed = memoryRead(backend, keys.device, nowMs);
      const ipUsed = memoryRead(backend, keys.ip, nowMs);
      return {
        used: deviceUsed,
        remaining: effectiveRemaining(deviceUsed, ipUsed, limits.limit, limits.ipLimit),
        ipUsed,
      };
    },
    async claimPass(kind, nonce, nowMs) {
      const backend = memoryBackend();
      const key = passClaimKey(kind, nonce, nowMs);
      const current = backend.refunds.get(key);
      if (current !== undefined && current > nowMs) return false;
      backend.refunds.set(key, nowMs + PASS_CLAIM_TTL_SECONDS * 1000);
      return true;
    },
  };
}

export function createQuotaStore(redis?: { url?: string; token?: string; fetchImpl?: typeof fetch }): QuotaStore {
  const url = redis?.url?.trim();
  const token = redis?.token?.trim();
  if (url && token) {
    return redisQuotaStore({ url, token, fetchImpl: redis?.fetchImpl });
  }
  return memoryQuotaStore();
}
