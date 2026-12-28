#!/usr/bin/env node
// Tiny OpenAI-compatible mock for local development and quota testing.
//
// Usage:
//   node scripts/mock-groq.mjs            # listens on 127.0.0.1:4010
//   KRYPTOS_GROQ_BASE_URL=http://127.0.0.1:4010/openai/v1 GROQ_API_KEY=test_12345678 \
//   QUOTA_SECRET=dev-secret-0123456789 npm run dev
//
// Control endpoints:
//   GET /stats   -> { fail, hits }
//   GET /fail    -> make chat completions return HTTP 500 (test refunds)
//   GET /ok      -> make chat completions succeed again
//   GET /reset   -> reset counters + failure mode
//
// Chat completions stream SSE when `stream: true`; JSON-mode requests get a
// small heuristic PII payload (Capitalised Pairs -> PERSON, emails -> EMAIL,
// phone numbers -> PHONE) so the free hosted detector can be exercised offline.

import http from "node:http";

const PORT = Number(process.env.MOCK_GROQ_PORT || 4010);
let fail = false;
let hits = 0;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (url.pathname === "/fail") {
    fail = true;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ fail, hits }));
    return;
  }
  if (url.pathname === "/ok") {
    fail = false;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ fail, hits }));
    return;
  }
  if (url.pathname === "/reset") {
    fail = false;
    hits = 0;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ fail, hits }));
    return;
  }
  if (url.pathname === "/stats") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ fail, hits }));
    return;
  }
  if (url.pathname.endsWith("/chat/completions") && req.method === "POST") {
    hits += 1;
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = JSON.parse(body || "{}");
    if (fail) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "mock upstream failure" } }));
      return;
    }
    const last = json.messages?.[json.messages.length - 1]?.content ?? "";
    if (json.response_format?.type === "json_object") {
      const entities = [];
      for (const m of last.matchAll(/[A-Z][a-z]+ [A-Z][a-z]+/g)) {
        entities.push({ text: m[0], kind: "PERSON" });
      }
      for (const m of last.matchAll(/[\w.+-]+@[\w-]+\.[\w.]+/g)) {
        entities.push({ text: m[0], kind: "EMAIL" });
      }
      const phone = last.match(/(?:\+212|0)[5-7][\d ]{7,}\d/);
      if (phone) entities.push({ text: phone[0], kind: "PHONE" });
      const content = JSON.stringify({ entities });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }));
      return;
    }
    const reply =
      "## Mock reply\n\nHello from the **mock Groq** server. You said: " + String(last).slice(0, 80);
    if (json.stream) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const pieces = reply.match(/.{1,12}/gs) ?? [];
      for (const piece of pieces) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
        await new Promise((r) => setTimeout(r, 15));
      }
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: reply } }] }));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: "not found " + url.pathname } }));
});

server.listen(PORT, "127.0.0.1", () => console.log(`mock groq on ${PORT}`));
