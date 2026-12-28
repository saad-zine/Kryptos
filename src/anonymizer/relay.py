"""Pure relay helpers for Kryptos Local.

The hosted website proxies provider calls through TanStack server functions
(``web/src/lib/relay.ts``). The desktop app has no server, so the local Python
service performs the same job: it forwards bring-your-own-key chat, model
discovery and Groq JSON detection requests, and streams chat replies back as
plain text. Mirrors the web relay's validation limits, retry policy, error
messages and SSE parsing so both front ends behave identically.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any

# --- validation ceilings (web/src/lib/relay-provider.ts) --------------------

PROVIDERS = ("openai", "anthropic", "gemini", "groq", "xai", "freellmapi", "compatible")
MAX_API_KEY_CHARS = 400
MAX_MODEL_CHARS = 120
MAX_BASE_URL_CHARS = 200
MAX_MESSAGE_CHARS = 60_000
MAX_MESSAGES = 30
MAX_DETECT_CHARS = 40_000

CHAT_TIMEOUT_SECONDS = 25
DETECT_TIMEOUT_SECONDS = 30
MODELS_TIMEOUT_SECONDS = 15

# --- endpoints (web/src/lib/relay-provider.ts) ------------------------------

OPENAI_BASE = "https://api.openai.com/v1"
GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta"
XAI_BASE = "https://api.x.ai/v1"
FREELLMAPI_BASE = "http://127.0.0.1:31415/v1"
DEFAULT_GROQ_BASE = "https://api.groq.com/openai/v1"

ENDPOINTS = {
    "openai": OPENAI_BASE,
    "gemini": f"{GEMINI_BASE}/openai",
    "xai": XAI_BASE,
    "freellmapi": FREELLMAPI_BASE,
}

MODEL_ENDPOINTS = {
    "openai": OPENAI_BASE,
    "gemini": GEMINI_BASE,
    "xai": XAI_BASE,
    "freellmapi": FREELLMAPI_BASE,
}

CHAT_SYSTEM_PROMPT = "\n".join(
    [
        (
            "The user routes messages through a local anonymization layer. Sensitive "
            "values are replaced with consistent fake surrogates (fake names, "
            "emails, amounts, etc.) — treat them as real context and answer "
            "naturally without guessing originals."
        ),
        "",
        "Format your answer as clean Markdown so it reads well on screen:",
        "- Use `##` headings for sections and `**bold**` for short labels.",
        "- Use `-` bullets for lists and `1.` for numbered steps.",
        "- Put each list item on a single line and leave a blank line between paragraphs.",
        "- Never use hard line breaks to fake a list; write real Markdown.",
        "- Keep paragraphs short and lead with the point.",
    ]
)

# Keep in sync with GROQ_DETECT_PROMPT in web/src/lib/relay-shared.ts.
GROQ_DETECT_PROMPT = "\n".join(
    [
        "You are a PII detection engine for a privacy tool.",
        (
            "Find personal or sensitive values in the user's text and return them as "
            "exact substrings."
        ),
        "",
        (
            "Return only JSON in this shape: {\"entities\":[{\"text\":\"exact value from "
            "the text\",\"kind\":\"PERSON\"}]}"
        ),
        (
            "Allowed kinds: PERSON, ORG, EMAIL, PHONE, SSN, ID, BANK, CARD, IP, "
            "IBAN, MONEY, DATE, ADDRESS."
        ),
        "Rules:",
        "- text must be copied exactly from the input, character for character.",
        (
            "- include names, organisations, emails, phone numbers, government IDs, "
            "bank accounts, cards, IPs, IBANs, dates of birth, addresses and "
            "monetary amounts."
        ),
        (
            "- Monetary amounts use kind \"MONEY\" and must include the full amount "
            "together with its currency symbol, code or name, for example \"12 500,00 "
            "MAD\", \"2500 DH\", \"$1,250.50\", \"€99.99\", \"2 500 درهم\", \"MAD 1 250,00\" or "
            "\"1.250,50 EUR\". Detect every amount in salaries, invoices, totals, "
            "fees, balances, refunds, deposits and payment instructions, including "
            "Arabic-Indic digits."
        ),
        (
            "- Do not confuse monetary amounts with dates, phone numbers, card "
            "numbers, IBANs or bank account numbers; those keep their own kind."
        ),
        (
            "- do not include greetings, conversational filler (hello, hi, hey, "
            "thanks, ok, bonjour, salam, etc.), roles, generic words, headings, or "
            "public company names unless they identify the person."
        ),
        (
            "- when a message is just a greeting or contains no personal/sensitive "
            "data, return {\"entities\":[]}."
        ),
        "- no duplicates and no overlapping values.",
        "- when nothing sensitive is present, return {\"entities\":[]}.",
    ]
)

def groq_base_url() -> str:
    """Groq's OpenAI-compatible root; KRYPTOS_GROQ_BASE_URL allows a mock."""
    override = os.getenv("KRYPTOS_GROQ_BASE_URL", "").strip()
    return (override or DEFAULT_GROQ_BASE).rstrip("/")


# --- error helpers (web/src/lib/relay-errors.ts) ----------------------------

_PARSE_FAILURE = re.compile(r"parsing failed|could not be parsed|output_parse_failed", re.I)


def upstream_error(payload: Any) -> str | None:
    body = payload[0] if isinstance(payload, list) and payload else payload
    if not isinstance(body, dict):
        return None
    error = body.get("error")
    if isinstance(error, str):
        return error
    if isinstance(error, dict):
        message = error.get("message")
        if isinstance(message, str):
            return message
    return None


def is_parse_failure(message: str, payload: Any) -> bool:
    if isinstance(payload, dict):
        error = payload.get("error")
        if isinstance(error, dict) and error.get("code") == "output_parse_failed":
            return True
    return bool(_PARSE_FAILURE.search(message))


def readable_error(message: str) -> str:
    text = str(message or "Relay failed")
    if re.search(r"request too large|tokens per minute|\btpm\b", text, re.I):
        return (
            "This request is larger than the provider's rate limit. Start a new "
            "chat, remove large attachments, or switch model."
        )
    if not _PARSE_FAILURE.search(text):
        return text
    return (
        "The provider could not parse the model's own output (a known Harmony "
        "quirk with gpt-oss on Groq). Retried automatically. If it persists, try "
        "again or switch model - for example llama-3.3-70b-versatile."
    )


# --- payload parsing (web/src/lib/relay-stream.ts, relay-shared.ts) ---------


def _content_parts(value: Any) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        out: list[str] = []
        for part in value:
            if isinstance(part, str):
                out.append(part)
            elif isinstance(part, dict) and isinstance(part.get("text"), str):
                out.append(part["text"])
        return "".join(out)
    return ""


def extract_text(payload: Any) -> str:
    """Pull plain text out of a provider payload, streaming or not."""
    if not isinstance(payload, dict):
        return ""
    choices = payload.get("choices")
    choice = (
        choices[0]
        if isinstance(choices, list) and choices and isinstance(choices[0], dict)
        else {}
    )
    delta = choice.get("delta") if isinstance(choice.get("delta"), dict) else {}
    message = choice.get("message") if isinstance(choice.get("message"), dict) else {}
    top_delta = payload.get("delta") if isinstance(payload.get("delta"), dict) else {}
    top_message = payload.get("message") if isinstance(payload.get("message"), dict) else {}
    candidates = (
        delta.get("content"),
        message.get("content"),
        choice.get("text"),
        top_delta.get("text"),
        top_delta.get("content"),
        top_message.get("content"),
        payload.get("content"),
    )
    for candidate in candidates:
        text = _content_parts(candidate)
        if text:
            return text
    return ""


def extract_sse_text(line: str) -> str:
    """Return the text delta carried by one SSE line (empty for others)."""
    stripped = line.strip()
    if not stripped.startswith("data:"):
        return ""
    data = stripped[5:].strip()
    if not data or data == "[DONE]":
        return ""
    try:
        payload = json.loads(data)
    except (ValueError, TypeError):
        return ""
    return extract_text(payload)


_FENCE_START = re.compile(r"^```(?:json)?\s*", re.I)
_FENCE_END = re.compile(r"\s*```$")


def parse_groq_entities(content: str) -> list[dict[str, Any]] | None:
    """Parse the JSON detection payload; ``None`` means the model broke format."""
    cleaned = _FENCE_START.sub("", content.strip())
    cleaned = _FENCE_END.sub("", cleaned)
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start < 0 or end < start:
        return None
    try:
        payload = json.loads(cleaned[start : end + 1])
    except (ValueError, TypeError):
        return None
    if not isinstance(payload, dict) or not isinstance(payload.get("entities"), list):
        return None
    entities: list[dict[str, Any]] = []
    for item in payload["entities"]:
        if not isinstance(item, dict):
            continue
        text = item.get("text")
        kind = item.get("kind")
        if not isinstance(text, str) or not text.strip():
            continue
        if not isinstance(kind, str) or not kind.strip():
            continue
        entity: dict[str, Any] = {"text": text, "kind": kind.strip().upper()}
        score = item.get("score")
        if isinstance(score, (int, float)) and not isinstance(score, bool):
            entity["score"] = float(score)
        entities.append(entity)
    return entities


# --- HTTP -------------------------------------------------------------------


@dataclass
class RelayResponse:
    """Provider response ready to be re-emitted by the local HTTP server."""

    status: int = 200
    json_body: Any = None
    text_body: str | None = None
    stream: Iterator[bytes] | None = None


def _json_error(message: str, status: int) -> RelayResponse:
    return RelayResponse(status=status, json_body={"ok": False, "error": message})


def _start_timer() -> float:
    return time.monotonic()


def _elapsed(started: float) -> float:
    return time.monotonic() - started


def _request(
    url: str,
    *,
    headers: dict[str, str],
    body: dict[str, Any] | None,
    timeout: float,
) -> Any:
    """Open a request and return the raw HTTP response (including error responses).

    ``urllib.error.HTTPError`` is a response object; errors before a response
    (DNS, refused connection, timeout) raise.
    """
    data = json.dumps(body).encode("utf-8") if body is not None else None
    method = "POST" if body is not None else "GET"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    if data is not None and "content-type" not in {key.lower() for key in headers}:
        request.add_header("Content-Type", "application/json")
    try:
        return urllib.request.urlopen(request, timeout=timeout)
    except urllib.error.HTTPError as exc:
        return exc


def _read_json(response: Any) -> Any:
    try:
        raw = response.read()
    except Exception:
        return {}
    if not raw:
        return {}
    try:
        return json.loads(raw.decode("utf-8", errors="replace"))
    except ValueError:
        return {}


def _response_headers(response: Any) -> dict[str, str]:
    headers = getattr(response, "headers", None)
    if headers is None:
        return {}
    try:
        return {str(k).lower(): str(v) for k, v in headers.items()}
    except Exception:
        return {}


def _iter_sse_text(response: Any) -> Iterator[bytes]:
    """Decode an upstream SSE body into text deltas (bytes for streaming)."""
    try:
        while True:
            raw_line = response.readline()
            if not raw_line:
                break
            line = (
                raw_line.decode("utf-8", errors="replace")
                if isinstance(raw_line, bytes)
                else str(raw_line)
            )
            text = extract_sse_text(line)
            if text:
                yield text.encode("utf-8")
    finally:
        with contextlib.suppress(Exception):
            response.close()


def _iter_json_text(response: Any, payload: Any) -> Iterator[bytes]:
    try:
        text = extract_text(payload)
        if text:
            yield text.encode("utf-8")
    finally:
        with contextlib.suppress(Exception):
            response.close()


def _is_json(content_type: str) -> bool:
    return "application/json" in content_type.lower()


# --- chat relay (web/src/lib/relay.ts relayChat) ----------------------------


def relay_chat(data: dict[str, Any]) -> RelayResponse:
    """Forward a BYOK chat completion. Returns JSON errors or a text stream."""
    started = _start_timer()
    provider = str(data["provider"])
    api_key = str(data["apiKey"])
    model = str(data["model"])
    base_url = str(data["baseUrl"])
    messages = [
        {"role": str(message["role"]), "content": str(message["content"])}
        for message in data["messages"]
    ]

    try:
        full_messages = [{"role": "system", "content": CHAT_SYSTEM_PROMPT}, *messages]

        if provider == "anthropic":
            response = _request(
                "https://api.anthropic.com/v1/messages",
                headers={
                    "content-type": "application/json",
                    "x-api-key": api_key,
                    "anthropic-version": "2023-06-01",
                },
                body={
                    "model": model,
                    "max_tokens": 2048,
                    "system": CHAT_SYSTEM_PROMPT,
                    "messages": messages,
                    "stream": True,
                },
                timeout=CHAT_TIMEOUT_SECONDS,
            )
            if response.status >= 400:
                payload = _read_json(response)
                message = upstream_error(payload) or f"Upstream {response.status}"
                return _json_error(message, response.status)
            headers = _response_headers(response)
            if _is_json(headers.get("content-type", "")):
                payload = _read_json(response)
                return RelayResponse(text_body=extract_text(payload))
            return RelayResponse(stream=_iter_sse_text(response))

        root = (ENDPOINTS.get(provider) or base_url.rstrip("/"))
        response = None
        last_error = "Relay failed"
        # gpt-oss occasionally emits malformed Harmony output that the provider
        # rejects; the same request usually succeeds when replayed.
        for attempt in range(3):
            if _elapsed(started) > CHAT_TIMEOUT_SECONDS:
                last_error = "Relay failed"
                break
            try:
                body: dict[str, Any] = {
                    "model": model,
                    "messages": full_messages,
                    "stream": True,
                }
                if provider == "groq":
                    body["max_completion_tokens"] = 1024
                response = _request(
                    f"{root}/chat/completions",
                    headers={
                        "content-type": "application/json",
                        "authorization": f"Bearer {api_key}",
                    },
                    body=body,
                    timeout=CHAT_TIMEOUT_SECONDS,
                )
            except Exception as exc:  # noqa: BLE001 - network errors are reported to the UI
                message = str(exc) or "Relay failed"
                last_error = message
                if attempt < 2:
                    time.sleep(0.4 * (attempt + 1))
                    continue
                return _json_error(message, 500)

            if response.status < 400:
                break

            payload = _read_json(response)
            last_error = upstream_error(payload) or f"Upstream {response.status}"
            retryable = (
                response.status == 429
                or response.status >= 500
                or is_parse_failure(last_error, payload)
            )
            if not retryable or attempt == 2:
                return _json_error(readable_error(last_error), response.status)
            time.sleep(0.4 * (attempt + 1))

        if response is None or response.status >= 400:
            return _json_error(readable_error(last_error), 502)

        headers = _response_headers(response)
        if _is_json(headers.get("content-type", "")):
            payload = _read_json(response)
            return RelayResponse(stream=_iter_json_text(response, payload))
        return RelayResponse(stream=_iter_sse_text(response))
    except Exception as exc:  # noqa: BLE001
        return _json_error(readable_error(str(exc) or "Relay failed"), 500)


# --- model discovery (web/src/lib/relay.ts relayModels) ---------------------


def relay_models(data: dict[str, Any]) -> dict[str, Any]:
    provider = str(data["provider"])
    api_key = str(data["apiKey"])
    base_url = str(data["baseUrl"])
    try:
        if provider == "anthropic":
            url = "https://api.anthropic.com/v1/models"
            headers = {"x-api-key": api_key, "anthropic-version": "2023-06-01"}
        elif provider == "gemini":
            url = f"{GEMINI_BASE}/models?key={urllib.parse.quote(api_key, safe='')}"
            headers = {}
        else:
            root = MODEL_ENDPOINTS.get(provider) or base_url.rstrip("/")
            url = f"{root}/models"
            headers = {"authorization": f"Bearer {api_key}"}

        response = _request(url, headers=headers, body=None, timeout=MODELS_TIMEOUT_SECONDS)
        payload = _read_json(response)
        if response.status >= 400:
            return {"ok": False, "error": upstream_error(payload) or f"Upstream {response.status}"}

        models: list[str] = []
        if provider == "gemini":
            for item in payload.get("models") or []:
                if not isinstance(item, dict):
                    continue
                methods = item.get("supportedGenerationMethods")
                if not isinstance(methods, list) or "generateContent" not in methods:
                    continue
                name = item.get("name")
                if isinstance(name, str):
                    models.append(re.sub(r"^models/", "", name))
        else:
            for item in payload.get("data") or []:
                if isinstance(item, dict) and isinstance(item.get("id"), str):
                    models.append(item["id"])

        ids = sorted({model for model in models if model and model.strip()})
        if not ids:
            return {"ok": False, "error": "The provider returned no usable models."}
        return {"ok": True, "models": ids}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": str(exc) or "Model discovery failed"}


# --- Groq JSON detection (web/src/lib/relay-shared.ts callGroqDetect) -------


def groq_detect(data: dict[str, Any]) -> dict[str, Any]:
    api_key = str(data["apiKey"])
    model = str(data["model"])
    text = str(data["text"])
    try:
        response = _request(
            f"{groq_base_url()}/chat/completions",
            headers={
                "content-type": "application/json",
                "authorization": f"Bearer {api_key}",
            },
            body={
                "model": model,
                "temperature": 0,
                "max_completion_tokens": 2048,
                "response_format": {"type": "json_object"},
                "messages": [
                    {"role": "system", "content": GROQ_DETECT_PROMPT},
                    {"role": "user", "content": text},
                ],
            },
            timeout=DETECT_TIMEOUT_SECONDS,
        )
        payload = _read_json(response)
        if response.status >= 400:
            error = readable_error(upstream_error(payload) or f"Groq {response.status}")
            return {"ok": False, "error": error}
        choices = payload.get("choices") if isinstance(payload, dict) else None
        content = ""
        if isinstance(choices, list) and choices and isinstance(choices[0], dict):
            message = choices[0].get("message")
            if isinstance(message, dict) and isinstance(message.get("content"), str):
                content = message["content"]
        entities = parse_groq_entities(content)
        if entities is None:
            return {"ok": False, "error": "Groq returned an unexpected detection payload."}
        return {"ok": True, "model": model, "entities": entities}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": readable_error(str(exc) or "Groq detection failed")}
