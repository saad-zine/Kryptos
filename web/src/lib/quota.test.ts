import assert from "node:assert/strict";
import test from "node:test";
import {
  DEVICE_COOKIE,
  FREE_PER_DAY,
  IP_DEVICE_CAP,
  QUOTA_HEADERS,
  PASS_TTL_MS,
  applyQuotaHeaders,
  b64urlDecode,
  b64urlEncode,
  firstForwardedIp,
  formatResetIn,
  hashIp,
  isDeviceToken,
  newDeviceToken,
  normalizeIp,
  quotaDeniedMessage,
  quotaErrorMessage,
  quotaKeys,
  secondsUntilReset,
  signToken,
  snapshotFrom,
  snapshotHeaders,
  utcDay,
  validateRunPass,
  verifyToken,
  type DeviceToken,
  type RunPass,
} from "./quota-core.ts";
import {
  CONSUME_SCRIPT,
  createQuotaStore,
  limitsFor,
  memoryQuotaStore,
  redisQuotaStore,
  resetMemoryQuotaStore,
} from "./quota-store.ts";

const SECRET = "test-secret-please-change";
const IDENTITY = { deviceId: "device-aaaa-1111", ipHash: "iphash-xxxx" };
const NOW = Date.UTC(2026, 11, 27, 12, 0, 0); // 2026-12-27T12:00:00Z

test("utc day boundaries and reset helpers", () => {
  assert.equal(utcDay(Date.UTC(2026, 11, 31, 23, 59, 59)), "2026-12-31");
  assert.equal(utcDay(Date.UTC(2027, 0, 1, 0, 0, 0)), "2027-01-01");
  assert.equal(secondsUntilReset(Date.UTC(2026, 11, 27, 23, 59, 30)), 30);
  assert.equal(secondsUntilReset(Date.UTC(2026, 11, 27, 23, 59, 59, 500)), 1);
  assert.equal(secondsUntilReset(Date.UTC(2026, 11, 27, 12, 0, 0)), 12 * 3600);
});

test("base64url helpers round-trip and reject junk", () => {
  const bytes = new TextEncoder().encode("héllo ✓ quota");
  const encoded = b64urlEncode(bytes);
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(Array.from(b64urlDecode(encoded) ?? []), Array.from(bytes));
  assert.equal(b64urlDecode("!!!"), null);
});

test("free tier is 3 anonymizations + 3 chat messages per day", () => {
  assert.deepEqual(FREE_PER_DAY, { anonymize: 3, chat: 3 });
  assert.equal(IP_DEVICE_CAP, 4);
});

test("memory store counts a device up to 3 and denies the 4th", async () => {
  resetMemoryQuotaStore();
  const store = memoryQuotaStore();
  const limits = limitsFor("anonymize");
  const results = [];
  for (let i = 0; i < 4; i += 1) {
    results.push(await store.consume("anonymize", IDENTITY, limits, NOW));
  }
  assert.deepEqual(
    results.map((r) => [r.allowed, r.used, r.remaining, r.reason]),
    [
      [true, 1, 2, undefined],
      [true, 2, 1, undefined],
      [true, 3, 0, undefined],
      [false, 3, 0, "device"],
    ],
  );
  const status = await store.status("anonymize", IDENTITY, limits, NOW);
  assert.equal(status.used, 3);
  assert.equal(status.remaining, 0);
});

test("anonymize and chat budgets are tracked independently", async () => {
  resetMemoryQuotaStore();
  const store = memoryQuotaStore();
  const a = limitsFor("anonymize");
  const c = limitsFor("chat");
  for (let i = 0; i < 3; i += 1) await store.consume("anonymize", IDENTITY, a, NOW);
  assert.equal((await store.status("anonymize", IDENTITY, a, NOW)).remaining, 0);
  assert.equal((await store.status("chat", IDENTITY, c, NOW)).remaining, 3);
  const firstChat = await store.consume("chat", IDENTITY, c, NOW);
  assert.equal(firstChat.allowed, true);
  assert.equal(firstChat.remaining, 2);
});

test("clearing cookies (new device id) hits the per-IP ceiling", async () => {
  resetMemoryQuotaStore();
  const store = memoryQuotaStore();
  const limits = limitsFor("anonymize"); // ipLimit = 3 * 4 = 12
  for (let device = 0; device < IP_DEVICE_CAP; device += 1) {
    const identity = { deviceId: `device-${device}`, ipHash: "same-ip" };
    for (let run = 0; run < 3; run += 1) {
      const result = await store.consume("anonymize", identity, limits, NOW);
      assert.equal(result.allowed, true);
    }
  }
  const freshCookie = { deviceId: "device-fresh", ipHash: "same-ip" };
  const denied = await store.consume("anonymize", freshCookie, limits, NOW);
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, "ip");
  const status = await store.status("anonymize", freshCookie, limits, NOW);
  assert.equal(status.used, 0, "the fresh device itself has used none");
  assert.equal(status.remaining, 0, "but the shared IP budget is exhausted");

  // Another IP is unaffected.
  const otherIp = { deviceId: "device-other", ipHash: "other-ip" };
  assert.equal((await store.consume("anonymize", otherIp, limits, NOW)).allowed, true);
});

test("refund gives one run back and is idempotent per nonce", async () => {
  resetMemoryQuotaStore();
  const store = memoryQuotaStore();
  const limits = limitsFor("chat");
  await store.consume("chat", IDENTITY, limits, NOW);
  await store.consume("chat", IDENTITY, limits, NOW);
  assert.equal((await store.status("chat", IDENTITY, limits, NOW)).used, 2);

  await store.refund("chat", IDENTITY, limits, NOW, "nonce-1");
  assert.equal((await store.status("chat", IDENTITY, limits, NOW)).used, 1);
  await store.refund("chat", IDENTITY, limits, NOW, "nonce-1");
  assert.equal((await store.status("chat", IDENTITY, limits, NOW)).used, 1, "same nonce ignored");
  await store.refund("chat", IDENTITY, limits, NOW, "nonce-2");
  assert.equal((await store.status("chat", IDENTITY, limits, NOW)).used, 0);
  await store.refund("chat", IDENTITY, limits, NOW, "nonce-3");
  assert.equal((await store.status("chat", IDENTITY, limits, NOW)).used, 0, "never negative");
});

test("counters reset at UTC midnight", async () => {
  resetMemoryQuotaStore();
  const store = memoryQuotaStore();
  const limits = limitsFor("anonymize");
  const late = Date.UTC(2026, 11, 27, 23, 59, 30);
  for (let i = 0; i < 3; i += 1) await store.consume("anonymize", IDENTITY, limits, late);
  assert.equal((await store.consume("anonymize", IDENTITY, limits, late)).allowed, false);
  const early = Date.UTC(2026, 11, 28, 0, 0, 1);
  const fresh = await store.consume("anonymize", IDENTITY, limits, early);
  assert.equal(fresh.allowed, true);
  assert.equal(fresh.remaining, 2);
});

test("device tokens are signed and validated", async () => {
  const token = newDeviceToken(NOW);
  assert.equal(isDeviceToken(token), true);
  assert.equal(isDeviceToken({ v: 2, id: "abcdefgh", iat: NOW }), false);
  assert.equal(isDeviceToken({ v: 1, id: "short", iat: NOW }), false);

  const signed = await signToken(token, SECRET);
  const verified = await verifyToken<DeviceToken>(signed, SECRET);
  assert.deepEqual(verified, token);
  assert.equal(await verifyToken(signed, "another-secret"), null);
  assert.equal(await verifyToken(`${signed}x`, SECRET), null);
  assert.equal(await verifyToken("", SECRET), null);
  assert.equal(await verifyToken("a.b.c", SECRET), null);

  // Tampered payload keeps the old signature and must fail.
  const [, signature] = signed.split(".");
  const forgedBody = b64urlEncode(
    new TextEncoder().encode(JSON.stringify({ v: 1, id: "attacker-device", iat: NOW })),
  );
  assert.equal(await verifyToken(`${forgedBody}.${signature}`, SECRET), null);
});

test("run passes are bound to device, kind, day and expiry", async () => {
  const pass: RunPass = {
    v: 1,
    sub: IDENTITY.deviceId,
    kind: "anonymize",
    day: utcDay(NOW),
    nonce: "nonce-12345678",
    exp: NOW + PASS_TTL_MS,
  };
  const signed = await signToken(pass, SECRET);
  const decoded = await verifyToken<RunPass>(signed, SECRET);
  const ok = validateRunPass(decoded, {
    deviceId: IDENTITY.deviceId,
    kind: "anonymize",
    day: utcDay(NOW),
    nowMs: NOW,
  });
  assert.ok(ok);
  assert.equal(
    validateRunPass(decoded, { deviceId: "other-device", kind: "anonymize", day: utcDay(NOW), nowMs: NOW }),
    null,
  );
  assert.equal(
    validateRunPass(decoded, { deviceId: IDENTITY.deviceId, kind: "chat", day: utcDay(NOW), nowMs: NOW }),
    null,
  );
  assert.equal(
    validateRunPass(decoded, { deviceId: IDENTITY.deviceId, kind: "anonymize", day: "2026-12-28", nowMs: NOW }),
    null,
  );
  assert.equal(
    validateRunPass(decoded, { deviceId: IDENTITY.deviceId, kind: "anonymize", day: utcDay(NOW), nowMs: NOW + PASS_TTL_MS }),
    null,
  );
  assert.equal(
    validateRunPass({ ...pass, nonce: "x" }, { deviceId: IDENTITY.deviceId, kind: "anonymize", day: utcDay(NOW), nowMs: NOW }),
    null,
  );
});

test("IP parsing and hashing are stable", async () => {
  assert.equal(normalizeIp(" 203.0.113.9 "), "203.0.113.9");
  assert.equal(normalizeIp("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(normalizeIp("203.0.113.9:443"), "203.0.113.9");
  assert.equal(normalizeIp("[2001:DB8::1]:443"), "2001:db8::1");
  assert.equal(normalizeIp(""), "unknown");
  assert.equal(firstForwardedIp("203.0.113.9, 70.41.3.18"), "203.0.113.9");
  assert.equal(firstForwardedIp(""), "unknown");
  const a = await hashIp("203.0.113.9", SECRET);
  const b = await hashIp("203.0.113.9", SECRET);
  const c = await hashIp("203.0.113.10", SECRET);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(a.includes("203"), false);
  assert.equal(a.length, 32);
});

test("snapshotFrom and header round-trip", () => {
  const snapshot = snapshotFrom({
    hosted: true,
    nowMs: NOW,
    anonymize: { deviceUsed: 2, ipUsed: 11 },
    chat: { deviceUsed: 0, ipUsed: 0 },
  });
  assert.equal(snapshot.day, "2026-12-27");
  assert.equal(snapshot.resetAt, "2026-12-28T00:00:00.000Z");
  assert.equal(snapshot.anonymize.limit, 3);
  assert.equal(snapshot.anonymize.remaining, 1, "min(device 1, ip 1)");
  assert.equal(snapshot.chat.remaining, 3);

  const headers = new Headers(snapshotHeaders(snapshot, { "x-test": "1" }));
  assert.equal(headers.get(QUOTA_HEADERS.anonymizeRemaining), "1");
  assert.equal(headers.get(QUOTA_HEADERS.chatRemaining), "3");
  assert.equal(headers.get("x-test"), "1");

  // Simulate a chat response that used one hosted message.
  const updated = applyQuotaHeaders(
    snapshot,
    new Headers({
      [QUOTA_HEADERS.hosted]: "1",
      [QUOTA_HEADERS.anonymizeRemaining]: "1",
      [QUOTA_HEADERS.chatRemaining]: "2",
      [QUOTA_HEADERS.resetAt]: snapshot.resetAt,
    }),
  );
  assert.equal(updated?.chat.remaining, 2);
  assert.equal(updated?.chat.used, 1);
  // Without a snapshot or hosted flag nothing is invented.
  assert.equal(applyQuotaHeaders(null, new Headers({ [QUOTA_HEADERS.hosted]: "1" })), null);
  assert.equal(applyQuotaHeaders(snapshot, new Headers({ [QUOTA_HEADERS.hosted]: "0" })), snapshot);
});

test("formatResetIn renders hours and minutes", () => {
  assert.equal(formatResetIn("2026-12-28T00:00:00.000Z", Date.UTC(2026, 11, 27, 12, 0, 0)), "12h");
  assert.equal(formatResetIn("2026-12-28T00:00:00.000Z", Date.UTC(2026, 11, 27, 22, 50, 0)), "1h 10m");
  assert.equal(formatResetIn("2026-12-28T00:00:00.000Z", Date.UTC(2026, 11, 27, 23, 59, 45)), "1m");
  assert.equal(formatResetIn("not-a-date", NOW), "soon");
});

test("redis store sends atomic EVAL and parses the result", async () => {
  const calls: { url: string; body: string[]; auth: string | null }[] = [];
  const replies: unknown[] = [
    [1, 1, 1, ""],
    [1, 2, 2, ""],
    [0, 3, 3, "device"],
    [0, 0, 12, "ip"],
    ["2", "5"],
    [1, 0],
  ];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: String(input),
      body: JSON.parse(String(init?.body)) as string[],
      auth: headers.get("authorization"),
    });
    const result = replies.shift();
    return new Response(JSON.stringify({ result }), { status: 200 });
  }) as typeof fetch;

  const store = redisQuotaStore({ url: "https://quota.example.upstash.io/", token: "tok", fetchImpl: fakeFetch });
  assert.equal(store.mode, "redis");
  const limits = limitsFor("anonymize");

  const first = await store.consume("anonymize", IDENTITY, limits, NOW);
  assert.equal(first.allowed, true);
  assert.equal(first.remaining, 2);
  assert.equal(calls[0].url, "https://quota.example.upstash.io");
  assert.equal(calls[0].auth, "Bearer tok");
  assert.equal(calls[0].body[0], "EVAL");
  assert.equal(calls[0].body[1], CONSUME_SCRIPT);
  assert.equal(calls[0].body[2], "2");
  assert.equal(calls[0].body[3], `kq:2026-12-27:anonymize:dev:${IDENTITY.deviceId}`);
  assert.equal(calls[0].body[4], `kq:2026-12-27:anonymize:ip:${IDENTITY.ipHash}`);
  assert.equal(calls[0].body[5], "3");
  assert.equal(calls[0].body[6], "12");
  assert.equal(calls[0].body[7], String(secondsUntilReset(NOW) + 120));

  const second = await store.consume("anonymize", IDENTITY, limits, NOW);
  assert.equal(second.remaining, 1);
  const third = await store.consume("anonymize", IDENTITY, limits, NOW);
  assert.equal(third.allowed, false);
  assert.equal(third.reason, "device");
  // The pre-check branch returns allowed=0, so remaining is computed locally.
  assert.equal(third.remaining, 0);
  const ipDenied = await store.consume("anonymize", IDENTITY, limits, NOW);
  assert.equal(ipDenied.allowed, false);
  assert.equal(ipDenied.reason, "ip");
  assert.equal(ipDenied.remaining, 0);

  const status = await store.status("anonymize", IDENTITY, limits, NOW);
  assert.equal(calls[4].body[0], "MGET");
  assert.equal(status.used, 2);
  assert.equal(status.ipUsed, 5);
  assert.equal(status.remaining, 1, "ip budget (12-5=7) vs device (3-2=1) -> min");

  await store.refund("anonymize", IDENTITY, limits, NOW, "refund-nonce");
  assert.equal(calls[5].body[0], "EVAL");
  assert.equal(calls[5].body[3], `kq:2026-12-27:anonymize:dev:${IDENTITY.deviceId}`);
  assert.equal(calls[5].body[5], `kq:2026-12-27:anonymize:refund:${"refund-nonce"}`);
});

test("redis store surfaces transport and payload errors", async () => {
  const failing = (async () => new Response("nope", { status: 500 })) as typeof fetch;
  const store = redisQuotaStore({ url: "https://quota.example", token: "tok", fetchImpl: failing });
  await assert.rejects(
    () => store.consume("chat", IDENTITY, limitsFor("chat"), NOW),
    /Quota store request failed \(500\)/,
  );
  const withError = (async () =>
    new Response(JSON.stringify({ error: "ERR wrong type" }), { status: 200 })) as typeof fetch;
  const store2 = redisQuotaStore({ url: "https://quota.example", token: "tok", fetchImpl: withError });
  await assert.rejects(() => store2.status("chat", IDENTITY, limitsFor("chat"), NOW), /ERR wrong type/);
});

test("createQuotaStore picks redis only when both URL and token exist", () => {
  assert.equal(createQuotaStore().mode, "memory");
  assert.equal(createQuotaStore({ url: "https://x", token: "" }).mode, "memory");
  assert.equal(createQuotaStore({ url: "https://x", token: "t" }).mode, "redis");
});

test("quota keys are partitioned by day, kind, device and IP", () => {
  assert.deepEqual(
    quotaKeys({ day: "2026-12-27", kind: "chat", deviceId: "d1", ipHash: "i1", nonce: "n1" }),
    {
      device: "kq:2026-12-27:chat:dev:d1",
      ip: "kq:2026-12-27:chat:ip:i1",
      refund: "kq:2026-12-27:chat:refund:n1",
    },
  );
  assert.equal(DEVICE_COOKIE, "kryptos_device");
});

test("desktop scope: IP-only limit is exactly 3 per kind per day", async () => {
  resetMemoryQuotaStore();
  const store = memoryQuotaStore();
  const desktopIdentity = { deviceId: "desktop-ip:abc", ipHash: "desktop:abc" };
  const desktopLimits = { limit: FREE_PER_DAY.chat, ipLimit: FREE_PER_DAY.chat };
  for (let i = 1; i <= 3; i += 1) {
    const result = await store.consume("chat", desktopIdentity, desktopLimits, NOW);
    assert.equal(result.allowed, true);
    assert.equal(result.remaining, 3 - i);
  }
  const denied = await store.consume("chat", desktopIdentity, desktopLimits, NOW);
  assert.equal(denied.allowed, false);
  assert.equal(denied.remaining, 0);
  // Another install on the same network shares the same IP bucket.
  const other = await store.consume("chat", { ...desktopIdentity }, desktopLimits, NOW);
  assert.equal(other.allowed, false);
  // The prefixed desktop hash does not collide with the web bucket for the same IP.
  const web = await store.consume(
    "chat",
    { deviceId: "web-device-1", ipHash: "abc" },
    limitsFor("chat"),
    NOW,
  );
  assert.equal(web.allowed, true);
  // Desktop chat and anonymize budgets stay independent.
  const desktopAnonymize = await store.consume(
    "anonymize",
    desktopIdentity,
    { limit: FREE_PER_DAY.anonymize, ipLimit: FREE_PER_DAY.anonymize },
    NOW,
  );
  assert.equal(desktopAnonymize.allowed, true);
  assert.equal(desktopAnonymize.remaining, 2);
});

test("run passes are single-use across run and refund", async () => {
  resetMemoryQuotaStore();
  const store = memoryQuotaStore();
  assert.equal(await store.claimPass("chat", "nonce-single-1", NOW), true);
  assert.equal(await store.claimPass("chat", "nonce-single-1", NOW + 1000), false);
  // Different kind or expired day partitions are independent.
  assert.equal(await store.claimPass("anonymize", "nonce-single-1", NOW), true);
  assert.equal(await store.claimPass("chat", "nonce-single-1", NOW + 2 * 24 * 3600 * 1000), true);
});

test("redis store claims a pass with SET NX EX", async () => {
  const calls: { url: string; auth: string | null; body: unknown }[] = [];
  const replies: unknown[] = ["OK", null];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: String(input),
      auth: headers.get("authorization"),
      body: JSON.parse(String(init?.body)),
    });
    return new Response(JSON.stringify({ result: replies.shift() }), { status: 200 });
  }) as typeof fetch;
  const store = redisQuotaStore({ url: "https://quota.example.upstash.io/", token: "tok", fetchImpl: fakeFetch });
  assert.equal(await store.claimPass("chat", "nonce-1", NOW), true);
  assert.equal(await store.claimPass("chat", "nonce-1", NOW), false);
  assert.deepEqual(calls[0].body, [
    "SET",
    "kq:2026-12-27:chat:pass:nonce-1",
    "1",
    "NX",
    "EX",
    "3600",
  ]);
});

test("desktop quota messages point to Settings instead of Kryptos Local", () => {
  assert.match(quotaDeniedMessage("chat", "ip", "desktop"), /Settings/);
  assert.doesNotMatch(quotaDeniedMessage("chat", "ip", "desktop"), /Kryptos Local/i);
  assert.match(quotaErrorMessage("chat", "unavailable", "desktop"), /Settings/);
  assert.match(quotaDeniedMessage("chat", "ip"), /Kryptos Local/i);
  assert.match(quotaErrorMessage("chat", "unavailable"), /Kryptos Local/i);
});
