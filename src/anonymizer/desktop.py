"""Kryptos Local desktop sidecars.

The desktop app (Tauri shell in ``desktop/``) starts up to three local
processes, all bound to 127.0.0.1 and only reachable from the app window:

``kryptos-detect``   (port 8123) fine-tuned PII model + masking service
                     (see :mod:`anonymizer.service`)
``kryptos-relay``    (port 8124) bring-your-own-key chat relay, model
                     discovery and Groq JSON detection (see :mod:`anonymizer.relay`)
``kryptos-imaging``  (port 8765) OCR + face blur + PDF anonymisation API
                     (see :mod:`anonymizer.api.app`)

Each entry point reads its port from the environment, accepts
``KRYPTOS_PARENT_PID`` so it exits when the desktop shell dies, and is also
importable for tests. Run one directly with ``python -m anonymizer.desktop
<detect|relay|imaging>`` or through a packaged PyInstaller binary.
"""

from __future__ import annotations

import ctypes
import os
import sys
import threading
import time
from collections.abc import Callable
from typing import Any, Literal

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, Field, field_validator

from anonymizer import relay

DEFAULT_PORTS = {"detect": 8123, "relay": 8124, "imaging": 8765}

# WebView origins for Tauri 2 plus the local web dev server used while
# developing the desktop UI in a browser.
DEFAULT_DESKTOP_ORIGINS = (
    "http://tauri.localhost",
    "https://tauri.localhost",
    "tauri://localhost",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://localhost:1420",
    "http://127.0.0.1:1420",
)


def desktop_origins() -> list[str]:
    """Origins allowed to call local sidecars, from KRYPTOS_ORIGINS if set."""
    raw = os.getenv("KRYPTOS_ORIGINS", "").strip()
    if not raw:
        return list(DEFAULT_DESKTOP_ORIGINS)
    return [origin.strip() for origin in raw.split(",") if origin.strip()]


def parent_watchdog(interval: float = 2.0) -> Callable[[], None] | None:
    """Return a loop that exits this process once KRYPTOS_PARENT_PID dies.

    The desktop shell kills its sidecars on exit; this covers the case where
    the shell itself crashes or is killed from Task Manager.
    """
    raw = os.getenv("KRYPTOS_PARENT_PID", "").strip()
    if not raw.isdigit():
        return None
    pid = int(raw)
    if pid <= 0 or pid == os.getpid():
        return None
    if sys.platform == "win32":
        import ctypes.wintypes as wintypes

        synchronize = 0x00100000
        infinite = 0xFFFFFFFF
        kernel32 = ctypes.windll.kernel32
        kernel32.OpenProcess.restype = wintypes.HANDLE
        handle = kernel32.OpenProcess(synchronize, False, pid)
        if not handle:
            # Parent already gone before we could attach.
            os._exit(0)

        def wait_windows() -> None:
            kernel32.WaitForSingleObject(handle, infinite)
            os._exit(0)

        def probe_windows() -> bool:
            return kernel32.WaitForSingleObject(handle, 0) == 0

        return _make_loop(wait_windows, probe_windows, interval)

    # POSIX: the parent pid becomes 1 (or another reaper) when our parent dies.
    original_ppid = os.getppid()

    def probe_posix() -> bool:
        return os.getppid() != original_ppid

    return _make_loop(None, probe_posix, interval)


def _make_loop(
    blocking: Callable[[], None] | None,
    probe: Callable[[], bool],
    interval: float,
) -> Callable[[], None]:
    def start() -> None:
        if blocking is not None:
            # A single blocking wait is enough on Windows: no polling needed.
            thread = threading.Thread(target=blocking, name="kryptos-parent-watch", daemon=True)
            thread.start()
            return

        def loop() -> None:
            while True:
                time.sleep(interval)
                if probe():
                    os._exit(0)

        threading.Thread(target=loop, name="kryptos-parent-watch", daemon=True).start()

    return start


def _start_watchdog() -> None:
    starter = parent_watchdog()
    if starter is not None:
        starter()


# --- relay app ---------------------------------------------------------------


class ChatMessageIn(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(max_length=relay.MAX_MESSAGE_CHARS)


class ChatRequest(BaseModel):
    provider: Literal["openai", "anthropic", "gemini", "groq", "xai", "freellmapi", "compatible"]
    apiKey: str = Field(min_length=8, max_length=relay.MAX_API_KEY_CHARS)
    model: str = Field(min_length=1, max_length=relay.MAX_MODEL_CHARS)
    baseUrl: str = Field(max_length=relay.MAX_BASE_URL_CHARS)
    messages: list[ChatMessageIn] = Field(min_length=1, max_length=relay.MAX_MESSAGES)

    @field_validator("baseUrl")
    @classmethod
    def _base_url(cls, value: str) -> str:
        if not value.startswith(("http://", "https://")):
            raise ValueError("baseUrl must be an http(s) URL")
        return value


class ModelsRequest(BaseModel):
    provider: Literal["openai", "anthropic", "gemini", "groq", "xai", "freellmapi", "compatible"]
    apiKey: str = Field(min_length=8, max_length=relay.MAX_API_KEY_CHARS)
    baseUrl: str = Field(max_length=relay.MAX_BASE_URL_CHARS)


class DetectRequest(BaseModel):
    apiKey: str = Field(min_length=8, max_length=relay.MAX_API_KEY_CHARS)
    model: str = Field(min_length=1, max_length=relay.MAX_MODEL_CHARS)
    text: str = Field(min_length=1, max_length=relay.MAX_DETECT_CHARS)


def create_relay_app() -> FastAPI:
    """FastAPI app exposing the desktop replacements for the web server fns."""
    app = FastAPI(title="Kryptos Local relay", version="1.0.0")
    app.add_middleware(
        CORSMiddleware,
        allow_origins=desktop_origins(),
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["content-type"],
    )

    @app.get("/health")
    def health() -> dict[str, Any]:
        return {"ok": True, "service": "kryptos-local-relay"}

    @app.post("/v1/chat")
    def chat(req: ChatRequest) -> Response:
        result = relay.relay_chat(req.model_dump())
        if result.json_body is not None:
            return JSONResponse(result.json_body, status_code=result.status)
        if result.stream is not None:
            return StreamingResponse(
                result.stream,
                media_type="text/plain; charset=utf-8",
                headers={"cache-control": "no-cache, no-transform"},
            )
        return Response(result.text_body or "", media_type="text/plain; charset=utf-8")

    @app.post("/v1/models")
    def models(req: ModelsRequest) -> Response:
        return JSONResponse(relay.relay_models(req.model_dump()))

    @app.post("/v1/detect")
    def detect(req: DetectRequest) -> Response:
        return JSONResponse(relay.groq_detect(req.model_dump()))

    @app.exception_handler(Exception)
    async def unexpected(_request: Request, exc: Exception) -> JSONResponse:  # pragma: no cover
        return JSONResponse({"ok": False, "error": str(exc) or "Unexpected error"}, status_code=500)

    return app


# --- entry points ------------------------------------------------------------


def _port(env_name: str, role: str) -> int:
    raw = os.getenv(env_name, "").strip()
    if raw.isdigit():
        return int(raw)
    return DEFAULT_PORTS[role]


def _run(app: Any, port: int) -> None:
    import uvicorn

    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning", access_log=False)


def run_detect() -> None:
    """Start the fine-tuned PII detection service (``anonymizer.service``)."""
    if not os.getenv("KRYPTOS_ORIGINS") and not os.getenv("ANONYMIZER_ALLOWED_ORIGINS"):
        os.environ["KRYPTOS_ORIGINS"] = ",".join(DEFAULT_DESKTOP_ORIGINS)
    from anonymizer.service import create_app

    _start_watchdog()
    _run(create_app(), _port("KRYPTOS_PORT", "detect"))


def run_relay() -> None:
    """Start the BYOK relay used by the desktop UI."""
    _start_watchdog()
    _run(create_relay_app(), _port("KRYPTOS_RELAY_PORT", "relay"))


def run_imaging() -> None:
    """Start the imaging API (OCR + face blur + PDF redaction)."""
    if not os.getenv("ANONYMIZER_ALLOWED_ORIGINS") and not os.getenv("KRYPTOS_ORIGINS"):
        os.environ["ANONYMIZER_ALLOWED_ORIGINS"] = ",".join(DEFAULT_DESKTOP_ORIGINS)
    from anonymizer.api.app import create_app

    _start_watchdog()
    _run(create_app(), _port("KRYPTOS_IMAGING_PORT", "imaging"))


ROLES = {"detect": run_detect, "relay": run_relay, "imaging": run_imaging}


def main(argv: list[str] | None = None) -> None:
    args = list(sys.argv[1:] if argv is None else argv)
    if not args or args[0] not in ROLES:
        raise SystemExit("usage: python -m anonymizer.desktop <detect|relay|imaging>")
    ROLES[args[0]]()


if __name__ == "__main__":
    main()
