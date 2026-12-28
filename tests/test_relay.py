"""Tests for the Kryptos Local relay (desktop BYOK proxy)."""

from __future__ import annotations

import json
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from fastapi.testclient import TestClient

from anonymizer import relay
from anonymizer.desktop import create_relay_app


@contextmanager
def mock_upstream(handler) -> Iterator[str]:
    """Run a tiny HTTP server on an ephemeral localhost port."""

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("content-length", "0") or 0)
            body = json.loads(self.rfile.read(length) or b"{}")
            handler(self, "POST", body)

        def do_GET(self) -> None:  # noqa: N802
            handler(self, "GET", None)

        def log_message(self, *_args: Any) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()


def send_json(handler: BaseHTTPRequestHandler, status: int, payload: Any) -> None:
    raw = json.dumps(payload).encode("utf-8")
    handler.send_response(status)
    handler.send_header("content-type", "application/json")
    handler.send_header("content-length", str(len(raw)))
    handler.end_headers()
    handler.wfile.write(raw)


def send_bytes(
    handler: BaseHTTPRequestHandler, status: int, content_type: str, body: bytes
) -> None:
    handler.send_response(status)
    handler.send_header("content-type", content_type)
    handler.send_header("content-length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


CHAT_BODY = {
    "provider": "compatible",
    "apiKey": "test-key-123456",
    "model": "test-model",
    "baseUrl": "http://127.0.0.1:9/unused",
    "messages": [{"role": "user", "content": "Hello [[PERSON_1]]"}],
}


def collect_text(response) -> str:
    return b"".join(response.iter_bytes()).decode("utf-8")


# --- pure parsing helpers ----------------------------------------------------


def test_extract_text_handles_provider_shapes():
    assert relay.extract_text({"choices": [{"delta": {"content": "hi"}}]}) == "hi"
    assert relay.extract_text({"choices": [{"message": {"content": "done"}}]}) == "done"
    assert relay.extract_text({"choices": [{"text": "legacy"}]}) == "legacy"
    assert relay.extract_text({"delta": {"text": "claude"}}) == "claude"
    assert relay.extract_text({"content": [{"type": "text", "text": "par"}]}) == "par"
    assert relay.extract_text({"choices": [{"delta": {"content": None}}]}) == ""
    assert relay.extract_text("nope") == ""


def test_extract_sse_text_only_reads_data_frames():
    assert relay.extract_sse_text('data: {"choices":[{"delta":{"content":"Yo"}}]}') == "Yo"
    assert relay.extract_sse_text("data: [DONE]") == ""
    assert relay.extract_sse_text(": keep-alive") == ""
    assert relay.extract_sse_text("data: not-json") == ""


def test_parse_groq_entities_accepts_fences_and_rejects_garbage():
    parsed = relay.parse_groq_entities(
        '```json\n{"entities":[{"text":"Youssef","kind":"person","score":0.9},'
        '{"text":"  "},{"text":"x"}]}\n```'
    )
    assert parsed == [{"text": "Youssef", "kind": "PERSON", "score": 0.9}]
    assert relay.parse_groq_entities("no json here") is None
    assert relay.parse_groq_entities('{"foo":[]}') is None


def test_upstream_error_and_readable_error():
    assert relay.upstream_error({"error": "boom"}) == "boom"
    assert relay.upstream_error({"error": {"message": "nested"}}) == "nested"
    assert relay.upstream_error([{"error": {"message": "first"}}]) == "first"
    assert relay.upstream_error({"nope": True}) is None

    tpm = relay.readable_error("Rate limit reached: tokens per minute exceeded")
    assert "rate limit" in tpm
    parse = relay.readable_error("Failed to parse output: output_parse_failed")
    assert "Harmony" in parse
    assert relay.readable_error("model not found") == "model not found"
    assert relay.is_parse_failure("x", {"error": {"code": "output_parse_failed"}})
    assert not relay.is_parse_failure("model not found", {})


# --- chat relay ---------------------------------------------------------------


def test_relay_chat_streams_text_and_retries_upstream_failures(monkeypatch):
    calls: list[dict[str, Any]] = []

    def upstream(handler, method, body):
        calls.append(body)
        if len(calls) == 1:
            send_json(handler, 503, {"error": {"message": "overloaded"}})
            return
        chunks = [
            'data: {"choices":[{"delta":{"content":"Bonjour "}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"[[PERSON_1]]"}}]}\n\n',
            "data: [DONE]\n\n",
        ]
        raw = "".join(chunks).encode("utf-8")
        handler.send_response(200)
        handler.send_header("content-type", "text/event-stream")
        handler.send_header("content-length", str(len(raw)))
        handler.end_headers()
        handler.wfile.write(raw)

    monkeypatch.setattr(relay.time, "sleep", lambda _seconds: None)
    with mock_upstream(upstream) as base:
        body = {**CHAT_BODY, "baseUrl": base}
        result = relay.relay_chat(body)

    assert result.json_body is None
    assert result.stream is not None
    assert b"".join(result.stream).decode("utf-8") == "Bonjour [[PERSON_1]]"
    assert len(calls) == 2
    assert calls[1]["model"] == "test-model"
    assert calls[1]["messages"][0]["role"] == "system"
    assert len(calls[1]["messages"]) == 2


def test_relay_chat_returns_json_error_for_client_errors(monkeypatch):
    monkeypatch.setattr(relay.time, "sleep", lambda _seconds: None)

    def upstream(handler, method, body):
        send_json(handler, 401, {"error": {"message": "Invalid API Key"}})

    with mock_upstream(upstream) as base:
        result = relay.relay_chat({**CHAT_BODY, "baseUrl": base})
    assert result.json_body == {"ok": False, "error": "Invalid API Key"}
    assert result.status == 401


def test_relay_chat_turns_non_stream_json_into_stream():
    def upstream(handler, method, body):
        send_json(handler, 200, {"choices": [{"message": {"content": "full answer"}}]})

    with mock_upstream(upstream) as base:
        result = relay.relay_chat({**CHAT_BODY, "baseUrl": base})
    assert result.stream is not None
    assert b"".join(result.stream).decode("utf-8") == "full answer"


# --- models + groq detect ------------------------------------------------------


def test_relay_models_sorts_and_dedupes():
    def upstream(handler, method, body):
        assert handler.headers.get("authorization") == "Bearer test-key-123456"
        send_json(handler, 200, {"data": [{"id": "zeta"}, {"id": "alpha"}, {"id": "zeta"}]})

    with mock_upstream(upstream) as base:
        result = relay.relay_models(
            {"provider": "compatible", "apiKey": "test-key-123456", "baseUrl": base}
        )
    assert result == {"ok": True, "models": ["alpha", "zeta"]}


def test_groq_detect_parses_entities_and_surfaces_errors(monkeypatch):
    mode = {"ok": True}

    def upstream(handler, method, body):
        if not mode["ok"]:
            send_json(handler, 429, {"error": {"message": "tokens per minute exceeded"}})
            return
        assert body["response_format"] == {"type": "json_object"}
        send_json(
            handler,
            200,
            {
                "choices": [
                    {
                        "message": {
                            "content": '{"entities":[{"text":"Youssef","kind":"PERSON"}]}'
                        }
                    }
                ]
            },
        )

    with mock_upstream(upstream) as base:
        monkeypatch.setenv("KRYPTOS_GROQ_BASE_URL", base)
        ok = relay.groq_detect({"apiKey": "gsk_test_123456", "model": "m", "text": "Youssef"})
        mode["ok"] = False
        limited = relay.groq_detect({"apiKey": "gsk_test_123456", "model": "m", "text": "Youssef"})
    assert ok == {"ok": True, "model": "m", "entities": [{"text": "Youssef", "kind": "PERSON"}]}
    assert limited["ok"] is False
    assert "rate limit" in limited["error"]


# --- FastAPI app ----------------------------------------------------------------


def test_relay_app_health_and_cors():
    client = TestClient(create_relay_app())
    res = client.get("/health", headers={"Origin": "http://tauri.localhost"})
    assert res.status_code == 200
    assert res.json() == {"ok": True, "service": "kryptos-local-relay"}
    assert res.headers["access-control-allow-origin"] == "http://tauri.localhost"


def test_relay_app_chat_streams(monkeypatch):
    def upstream(handler, method, body):
        raw = b'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n'
        send_bytes(handler, 200, "text/event-stream", raw)

    with mock_upstream(upstream) as base:
        client = TestClient(create_relay_app())
        res = client.post("/v1/chat", json={**CHAT_BODY, "baseUrl": base})
    assert res.status_code == 200
    assert res.headers["content-type"].startswith("text/plain")
    assert res.text == "OK"


def test_relay_app_rejects_oversized_or_invalid_requests():
    client = TestClient(create_relay_app())
    bad_key = client.post("/v1/chat", json={**CHAT_BODY, "apiKey": "short"})
    assert bad_key.status_code == 422
    bad_messages = client.post("/v1/chat", json={**CHAT_BODY, "messages": []})
    assert bad_messages.status_code == 422
    too_long = client.post(
        "/v1/chat",
        json={
            **CHAT_BODY,
            "messages": [{"role": "user", "content": "x" * (relay.MAX_MESSAGE_CHARS + 1)}],
        },
    )
    assert too_long.status_code == 422
