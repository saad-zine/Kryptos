"""Detector weight dtype selection (CPU memory safety)."""

from __future__ import annotations

import pytest
import torch

from anonymizer.detectors.ner import resolve_dtype


def test_default_dtype_is_bfloat16(monkeypatch):
    monkeypatch.delenv("ANONYMIZER_DTYPE", raising=False)
    assert resolve_dtype("cpu") == torch.bfloat16
    assert resolve_dtype("cuda") == torch.bfloat16
    assert resolve_dtype("cuda:0") == torch.bfloat16
    assert resolve_dtype("mps") == torch.float16


def test_dtype_override(monkeypatch):
    monkeypatch.setenv("ANONYMIZER_DTYPE", "float32")
    assert resolve_dtype("cpu") == torch.float32


def test_invalid_dtype_override_raises(monkeypatch):
    monkeypatch.setenv("ANONYMIZER_DTYPE", "not-a-dtype")
    with pytest.raises(ValueError, match="ANONYMIZER_DTYPE"):
        resolve_dtype("cpu")
