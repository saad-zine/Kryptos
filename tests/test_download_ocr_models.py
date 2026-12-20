"""Offline tests for scripts/download_ocr_models.py (network is stubbed)."""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "download_ocr_models.py"


def load_script():
    spec = importlib.util.spec_from_file_location("download_ocr_models", SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeResponse:
    def __init__(self, payload: bytes):
        self.payload = payload

    def read(self):
        return self.payload

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def test_download_saves_model_payload(tmp_path, monkeypatch):
    module = load_script()
    payload = b"\x00" * (module.MIN_VALID_SIZE + 1)
    monkeypatch.setattr(module.urllib.request, "urlopen", lambda *a, **k: FakeResponse(payload))
    destination = tmp_path / "latin.onnx"

    result = module.download("https://example.test/model.onnx", destination)

    assert result == destination
    assert destination.read_bytes() == payload


def test_download_refuses_tiny_or_html_payload(tmp_path, monkeypatch):
    module = load_script()
    destination = tmp_path / "latin.onnx"

    monkeypatch.setattr(module.urllib.request, "urlopen", lambda *a, **k: FakeResponse(b"tiny"))
    with pytest.raises(RuntimeError):
        module.download("https://example.test/model.onnx", destination)

    html = b"<!DOCTYPE html>" + b" " * (module.MIN_VALID_SIZE + 10)
    monkeypatch.setattr(module.urllib.request, "urlopen", lambda *a, **k: FakeResponse(html))
    with pytest.raises(RuntimeError):
        module.download("https://example.test/model.onnx", destination)
    assert not destination.exists()


def test_download_does_not_overwrite_by_default(tmp_path):
    module = load_script()
    destination = tmp_path / "existing.onnx"
    destination.write_bytes(b"x")
    with pytest.raises(FileExistsError):
        module.download("https://example.test/model.onnx", destination)
