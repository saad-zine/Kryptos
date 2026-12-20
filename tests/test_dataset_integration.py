"""Opt-in tests driven by the team's external dataset.

Set ``ANONYMIZER_TEST_DATASET`` to a directory containing images and/or scanned
PDFs. These tests are marked ``integration`` and skip when the variable is not
set, so the default suite stays fast and offline.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from anonymizer.imaging.documents import load_page_images

MEDIA_SUFFIXES = {".png", ".jpg", ".jpeg", ".bmp", ".tif", ".tiff", ".webp", ".pdf"}


@pytest.mark.integration
def test_external_dataset_contains_readable_documents(external_dataset: Path):
    files = sorted(
        path
        for path in external_dataset.rglob("*")
        if path.is_file() and path.suffix.lower() in MEDIA_SUFFIXES
    )
    assert files, f"no image or PDF found under {external_dataset}"

    for path in files[:3]:
        pages = load_page_images(path, dpi=100)
        assert pages, f"no page decoded from {path.name}"
        assert all(page.ndim == 3 and page.shape[2] == 3 for page in pages)
