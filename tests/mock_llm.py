"""Minimal OpenAI-compatible mock used to exercise the chat pipeline offline.

It streams a canned Markdown answer that references the placeholder tokens the
anonymizer sent, plus one token that was never issued. That makes the reply
audit ("3 protected · 1 invented") and the green highlighting observable
without calling a paid provider.

Run:  python -m tests.mock_llm --port 8199
Then point the app at http://127.0.0.1:8199/v1 with any API key.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import re
import time

import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import StreamingResponse

TOKEN_RE = re.compile(r"\[\[[A-Z]{2,}_\d+\]\]")

app = FastAPI(title="Mock OpenAI provider")


def answer(prompt: str) -> str:
    tokens = []
    for token in TOKEN_RE.findall(prompt):
        if token not in tokens:
            tokens.append(token)
    who = next((t for t in tokens if t.startswith("[[PERSON")), "the patient")
    where = next((t for t in tokens if t.startswith("[[ADDRESS")), "the clinic")
    phone = next((t for t in tokens if t.startswith("[[PHONE")), None)
    email = next((t for t in tokens if t.startswith("[[EMAIL")), None)
    lines = [
        "## Summary",
        "",
        f"Confirmed the intake for **{who}** at {where}. The record is complete.",
        "",
        "### Next steps",
        "",
        f"1. Call {who} back to confirm the appointment.",
        "2. File the signed consent form.",
        "",
    ]
    if phone or email:
        lines += ["### Contact on file", ""]
        if phone:
            lines.append(f"- Phone: {phone}")
        if email:
            lines.append(f"- Email: {email}")
        lines.append("")
    lines += [
        "> Note: the record also mentions [[PERSON_9]], which was not in the",
        "> anonymized transcript, so ignore it.",
    ]
    return "\n".join(lines)


@app.post("/v1/chat/completions")
async def chat(request: Request):
    body = await request.json()
    messages = body.get("messages", [])
    users = [m for m in messages if m.get("role") == "user"]
    prompt = str(users[-1].get("content", "")) if users else ""
    text = answer(prompt)
    stream = bool(body.get("stream"))

    if not stream:
        return {
            "id": "mock-1",
            "object": "chat.completion",
            "choices": [
                {"message": {"role": "assistant", "content": text}, "finish_reason": "stop"}
            ],
        }

    def frames():
        step = 12
        for i in range(0, len(text), step):
            chunk = {
                "id": "mock-1",
                "object": "chat.completion.chunk",
                "choices": [{"delta": {"content": text[i : i + step]}, "index": 0}],
            }
            yield f"data: {json.dumps(chunk)}\n\n"
            time.sleep(0.03)
        yield "data: [DONE]\n\n"

    # Delay the headers so the "sending to <model>" stage is observable.
    await asyncio.sleep(6)
    return StreamingResponse(frames(), media_type="text/event-stream")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8199)
    uvicorn.run(app, host="127.0.0.1", port=parser.parse_args().port, log_level="warning")


if __name__ == "__main__":
    main()
