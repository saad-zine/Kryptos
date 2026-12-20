"""Tests for the local OCR benchmark and its fixture matrix."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

from anonymizer.imaging.types import OcrResult
from training import ocr_bench

FIXTURE_ROOT = Path(__file__).resolve().parent / "fixtures" / "ocr"
MANIFEST_PATH = FIXTURE_ROOT / "manifest.json"
BENCHMARK_JSON = Path(__file__).resolve().parents[1] / "training" / "ocr_bench.json"


def load_manifest() -> dict:
    return json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))


def test_fixture_matrix_covers_languages_and_failure_modes():
    manifest = load_manifest()
    fixtures = manifest["fixtures"]
    ids = {fixture["id"] for fixture in fixtures}
    assert {
        "en_invoice",
        "fr_lettre",
        "ar_identity",
        "mixed_fr_ar",
        "rotated_fr",
        "low_contrast_en",
        "noisy_scan_en",
        "photo_exif_fr",
        "form_table_fr",
        "multi_page_fr_ar",
    } <= ids

    languages = {language for fixture in fixtures for language in fixture["languages"]}
    assert {"ar", "fr", "en"} <= languages
    kinds = " ".join(str(fixture["kind"]) for fixture in fixtures)
    for keyword in (
        "clean",
        "rotated",
        "low-contrast",
        "noisy",
        "exif",
        "table",
        "mixed",
        "multi-page",
    ):
        assert keyword in kinds

    for fixture in fixtures:
        path = FIXTURE_ROOT / fixture["file"]
        assert path.is_file(), f"missing fixture {path.name}"
        assert path.stat().st_size > 0
        for page in fixture["pages"]:
            assert page["language"]
            assert page["transcript"].strip()
            assert page["fields"]


def test_fixture_files_decode_to_the_declared_pages():
    from anonymizer.imaging.documents import load_page_images

    manifest = load_manifest()
    for fixture in manifest["fixtures"]:
        images = load_page_images(FIXTURE_ROOT / fixture["file"], dpi=120)
        assert len(images) == len(fixture["pages"]), fixture["id"]
        assert all(image.ndim == 3 and image.shape[2] == 3 for image in images)


def test_exif_photo_fixture_is_upright_after_loading():
    from PIL import Image

    from anonymizer.imaging.documents import load_page_images

    with Image.open(FIXTURE_ROOT / "photo_exif_fr.jpg") as stored:
        stored_width, stored_height = stored.size
    assert stored_height > stored_width  # stored pixels are sideways
    loaded = load_page_images(FIXTURE_ROOT / "photo_exif_fr.jpg")[0]
    assert loaded.shape[1] > loaded.shape[0]  # EXIF orientation applied


def test_normalisation_handles_french_accents_and_arabic_marks():
    assert ocr_bench.normalize_text("Célia  Naudin, 75005 Paris !") == (
        "célia naudin 75005 paris"
    )
    assert ocr_bench.normalize_text("المملكة المغربية") == "المملكة المغربية"
    assert ocr_bench.normalize_text("العَرَبِيَّة") == "العربية"
    assert ocr_bench.normalize_text("مـــركب") == "مركب"


def test_error_rate_metrics():
    assert ocr_bench.character_error_rate("Facture 2026", "Facture 2026") == 0.0
    assert ocr_bench.character_error_rate("", "") == 0.0
    assert ocr_bench.character_error_rate("", "texte") == 1.0
    assert ocr_bench.character_error_rate("abcd", "abxd") == pytest.approx(0.25)
    assert ocr_bench.word_error_rate("le chat dort", "le chien dort") == pytest.approx(1 / 3)
    assert ocr_bench.word_error_rate("Célia Naudin", "Célia Naudin") == 0.0
    assert ocr_bench.levenshtein_distance("kitten", "sitting") == 3
    assert ocr_bench.levenshtein_distance([], ["a", "b"]) == 2


def test_field_recall_matches_normalised_fields():
    text = "Facture n° FA-2026-009\nClient: Omar Idrissi\nالمستأجر: عمر إدريسي"
    fields = ["FA-2026-009", "Omar Idrissi", "عمر إدريسي", "absent"]
    assert ocr_bench.field_recall(fields, text) == pytest.approx(0.75)
    assert ocr_bench.field_recall([], text) is None
    result = ocr_bench.score_text(text, text, fields)
    assert result == {
        "cer": 0.0,
        "wer": 0.0,
        "field_recall": 0.75,
    }


class StaticEngine:
    def __init__(self, replies=None, failure: Exception | None = None):
        self.replies = replies
        self.failure = failure
        self.calls: list[tuple[tuple[int, ...], object]] = []

    def read(self, image, transform=None):
        self.calls.append((image.shape, transform))
        if self.failure is not None:
            raise self.failure
        text = self.replies.pop(0) if self.replies else ""
        return OcrResult(text=text, blocks=[], languages=[], status="success")


def test_run_benchmark_aggregates_metrics_and_preprocessing(monkeypatch):
    manifest = {
        "fixtures": [
            {
                "id": "doc_one",
                "file": "one.png",
                "kind": "clean",
                "languages": ["fr"],
                "pages": [
                    {
                        "language": "fr",
                        "transcript": "Bonjour Célia",
                        "fields": ["Célia"],
                    }
                ],
            },
            {
                "id": "doc_two",
                "file": "two.pdf",
                "kind": "multi-page",
                "languages": ["fr", "ar"],
                "pages": [
                    {"language": "fr", "transcript": "Première page", "fields": ["Première"]},
                    {"language": "ar", "transcript": "الصفحة الثانية", "fields": ["الثانية"]},
                ],
            },
        ]
    }
    images = [np.full((40, 60, 3), 255, dtype=np.uint8)]
    calls = {"loader": 0}

    def loader(path: Path):
        calls["loader"] += 1
        expected = 1 if path.name == "one.png" else 2
        return images * expected

    baseline = StaticEngine(replies=["Bonjour Celia", "Premiere page"])
    improved = StaticEngine(
        replies=["Bonjour Célia", "Première page", "الصفحة الثانية"]
    )
    factories = {
        "baseline_eng_only_raw": lambda: baseline,
        "multilingual_preprocessed": lambda: improved,
    }
    report = ocr_bench.run_benchmark(
        manifest,
        Path("."),
        config_names=list(factories),
        configs=ocr_bench.BENCHMARK_CONFIGS,
        engine_factories=factories,
        loader=loader,
        clock=lambda: 0.1,
    )

    assert calls["loader"] == 4  # two configs x two fixtures
    assert len(baseline.calls) == 3  # one + two pages
    assert len(improved.calls) == 3
    assert all(transform is None for _, transform in baseline.calls)
    assert all(transform is not None for _, transform in improved.calls)

    baseline_result = report["results"]["baseline_eng_only_raw"]
    improved_result = report["results"]["multilingual_preprocessed"]
    assert baseline_result["fixture_count"] == 2
    assert baseline_result["page_count"] == 3
    assert improved_result["page_count"] == 3
    assert improved_result["mean_cer"] < baseline_result["mean_cer"]
    assert improved_result["mean_wer"] < baseline_result["mean_wer"]
    assert improved_result["mean_field_recall"] > baseline_result["mean_field_recall"]
    assert improved_result["fixtures"]["doc_one"]["field_recall"] == 1.0
    steps = improved_result["fixtures"]["doc_one"]["preprocess_steps"]
    assert "clahe" in steps[0]
    assert report["baseline"] == "baseline_eng_only_raw"
    assert report["comparison"][0]["config"] == "baseline_eng_only_raw"

    # Multi-page order is preserved in the concatenated hypothesis.
    ordered = ocr_bench.run_benchmark(
        manifest,
        Path("."),
        config_names=["multilingual_preprocessed"],
        configs=ocr_bench.BENCHMARK_CONFIGS,
        engine_factories={"multilingual_preprocessed": lambda: StaticEngine(
            replies=["Bonjour Célia", "Première page", "الصفحة الثانية"]
        )},
        loader=loader,
        clock=lambda: 0.0,
        include_text=True,
    )
    assert (
        ordered["results"]["multilingual_preprocessed"]["fixtures"]["doc_two"]["hypothesis"]
        == "Première page\nالصفحة الثانية"
    )
    assert ordered["results"]["multilingual_preprocessed"]["mean_cer"] == 0.0


def test_run_benchmark_records_page_failures_without_aborting():
    manifest = {
        "fixtures": [
            {
                "id": "broken",
                "file": "broken.png",
                "languages": ["en"],
                "pages": [
                    {"language": "en", "transcript": "Invoice 42", "fields": ["42"]},
                ],
            }
        ]
    }
    engine = StaticEngine(failure=RuntimeError("backend down"))
    ticks = iter([0.0, 0.25])
    report = ocr_bench.run_benchmark(
        manifest,
        Path("."),
        config_names=["multilingual_raw"],
        configs=ocr_bench.BENCHMARK_CONFIGS,
        engine_factories={"multilingual_raw": lambda: engine},
        loader=lambda path: [np.zeros((40, 60, 3), dtype=np.uint8)],
        clock=lambda: next(ticks),
    )
    record = report["results"]["multilingual_raw"]["fixtures"]["broken"]
    assert record["errors"] == ["RuntimeError"]
    assert record["cer"] >= 1.0
    assert record["field_recall"] == 0.0
    assert record["latency_seconds"] == 0.25


def test_run_benchmark_rejects_unknown_config_and_missing_factory():
    manifest = {"fixtures": []}
    with pytest.raises(ValueError, match="unknown benchmark config"):
        ocr_bench.run_benchmark(manifest, Path("."), config_names=["nope"])
    with pytest.raises(ValueError, match="missing engine factory"):
        ocr_bench.run_benchmark(
            manifest,
            Path("."),
            config_names=["multilingual_raw"],
            engine_factories={},
        )


def test_default_engine_factory_uses_eng_only_baseline_and_multilingual_factory(monkeypatch):
    captured = {}

    def fake_easyocr(*, languages):
        captured["easyocr"] = tuple(languages)
        return SimpleNamespace(kind="easyocr")

    def fake_build(languages):
        captured["factory"] = tuple(languages)
        return SimpleNamespace(kind="factory")

    monkeypatch.setattr(ocr_bench, "EasyOcrEngine", fake_easyocr)
    monkeypatch.setattr(ocr_bench, "build_ocr_engine", fake_build)

    assert ocr_bench._default_engine_factory(
        ocr_bench.BENCHMARK_CONFIGS["baseline_eng_only_raw"]
    ).kind == "easyocr"
    assert captured["easyocr"] == ("en",)
    assert ocr_bench._default_engine_factory(
        ocr_bench.BENCHMARK_CONFIGS["multilingual_preprocessed"]
    ).kind == "factory"
    assert captured["factory"] == ("fr", "en", "ar")


def test_recorded_benchmark_json_covers_manifest_and_shows_improvement():
    assert BENCHMARK_JSON.is_file(), "run training/ocr_bench.py to record the baseline"
    report = json.loads(BENCHMARK_JSON.read_text(encoding="utf-8"))
    manifest = load_manifest()
    fixture_ids = {fixture["id"] for fixture in manifest["fixtures"]}

    assert report["schema_version"] == 1
    assert report["baseline"] == "baseline_eng_only_raw"
    assert set(report["results"]) == set(ocr_bench.BENCHMARK_CONFIGS)
    for name, result in report["results"].items():
        assert set(result["fixtures"]) == fixture_ids, name
        assert result["fixture_count"] == len(fixture_ids)
        for fixture_result in result["fixtures"].values():
            assert fixture_result["cer"] >= 0.0
            assert fixture_result["wer"] >= 0.0
            assert fixture_result["field_recall"] is None or (
                0.0 <= fixture_result["field_recall"] <= 1.0
            )
            if "errors" in fixture_result:
                assert fixture_result["errors"]
        if ocr_bench.BENCHMARK_CONFIGS[name]["preprocess"]:
            assert any(
                "clahe" in page_steps
                for item in result["fixtures"].values()
                for page_steps in item.get("preprocess_steps", [])
            )

    baseline = report["results"]["baseline_eng_only_raw"]
    chosen = report["results"]["multilingual_preprocessed"]
    assert chosen["mean_cer"] < baseline["mean_cer"]
    assert chosen["mean_wer"] < baseline["mean_wer"]
    assert chosen["mean_field_recall"] > baseline["mean_field_recall"]
    # Arabic fixtures must improve materially over the eng-only baseline.
    for fixture_id in ("ar_identity",):
        assert chosen["fixtures"][fixture_id]["cer"] < baseline["fixtures"][fixture_id]["cer"]
    assert report["targets"]["arabic_cer_relative_reduction_min"] >= 0.5


def test_main_writes_report_file(tmp_path, monkeypatch, capsys):
    sample = {
        "comparison": [
            {
                "config": "multilingual_preprocessed",
                "mean_cer": 0.1,
                "mean_wer": 0.2,
                "mean_field_recall": 0.8,
                "total_latency_seconds": 1.5,
            }
        ]
    }
    calls = {}

    def fake_run(manifest, root, *, config_names=None, include_text=False):
        calls["manifest_fixtures"] = len(manifest["fixtures"])
        calls["root"] = root
        calls["configs"] = config_names
        calls["include_text"] = include_text
        return sample

    monkeypatch.setattr(ocr_bench, "run_benchmark", fake_run)
    output = tmp_path / "bench.json"
    code = ocr_bench.main(["--output", str(output), "--configs", "multilingual_preprocessed"])
    assert code == 0
    assert json.loads(output.read_text(encoding="utf-8")) == sample
    assert calls["manifest_fixtures"] == 10
    assert calls["root"] == FIXTURE_ROOT
    assert calls["configs"] == ["multilingual_preprocessed"]
    assert calls["include_text"] is False
    assert "multilingual_preprocessed" in capsys.readouterr().out


def _metric_result(cer: float, wer: float, recall: float, latency: float) -> dict:
    return {
        "description": "",
        "languages": ["fr", "en", "ar"],
        "preprocess": False,
        "fixture_count": 1,
        "page_count": 1,
        "mean_cer": cer,
        "mean_wer": wer,
        "mean_field_recall": recall,
        "total_latency_seconds": latency,
        "fixtures": {},
    }


def test_merge_report_preserves_other_configs_and_recomputes_deltas():
    existing = ocr_bench._assemble_report(
        {
            "baseline_eng_only_raw": _metric_result(0.2, 0.3, 0.5, 10.0),
            "multilingual_raw": _metric_result(0.1, 0.2, 0.7, 12.0),
        }
    )
    partial = ocr_bench._assemble_report(
        {"multilingual_preprocessed": _metric_result(0.05, 0.1, 0.9, 14.0)}
    )
    assert partial["baseline"] is None

    merged = ocr_bench._merge_report(partial, existing)
    assert list(merged["results"]) == [
        "baseline_eng_only_raw",
        "multilingual_raw",
        "multilingual_preprocessed",
    ]
    assert merged["baseline"] == "baseline_eng_only_raw"
    assert [row["config"] for row in merged["comparison"]] == [
        "baseline_eng_only_raw",
        "multilingual_raw",
        "multilingual_preprocessed",
    ]
    chosen = merged["comparison"][-1]
    assert chosen["cer_delta_vs_baseline"] == pytest.approx(-0.15)
    assert chosen["wer_delta_vs_baseline"] == pytest.approx(-0.2)
    assert chosen["field_recall_delta_vs_baseline"] == pytest.approx(0.4)

    # Incompatible or unreadable previous reports are ignored safely.
    stale_schema = {**existing, "schema_version": 0}
    assert list(ocr_bench._merge_report(partial, stale_schema)["results"]) == [
        "multilingual_preprocessed"
    ]
    stale_manifest = {**existing, "manifest": "other.json"}
    assert list(ocr_bench._merge_report(partial, stale_manifest)["results"]) == [
        "multilingual_preprocessed"
    ]
    assert ocr_bench._merge_report(partial, None) == partial


def test_main_partial_configs_merge_into_existing_report_unless_replaced(
    tmp_path, monkeypatch
):
    output = tmp_path / "bench.json"
    existing = ocr_bench._assemble_report(
        {
            "baseline_eng_only_raw": _metric_result(0.2, 0.3, 0.5, 10.0),
            "multilingual_raw": _metric_result(0.1, 0.2, 0.7, 12.0),
        }
    )
    output.write_text(json.dumps(existing), encoding="utf-8")
    fresh = ocr_bench._assemble_report(
        {"multilingual_preprocessed": _metric_result(0.05, 0.1, 0.9, 14.0)}
    )
    assert ocr_bench._merge_report(fresh, existing)["results"] == {
        "baseline_eng_only_raw": existing["results"]["baseline_eng_only_raw"],
        "multilingual_raw": existing["results"]["multilingual_raw"],
        "multilingual_preprocessed": fresh["results"]["multilingual_preprocessed"],
    }
    monkeypatch.setattr(
        ocr_bench, "run_benchmark", lambda *args, **kwargs: fresh
    )

    code = ocr_bench.main(["--output", str(output), "--configs", "multilingual_preprocessed"])
    assert code == 0
    loaded = json.loads(output.read_text(encoding="utf-8"))
    assert set(loaded["results"]) == set(ocr_bench.BENCHMARK_CONFIGS)
    assert loaded["baseline"] == "baseline_eng_only_raw"
    assert loaded["results"]["multilingual_preprocessed"]["mean_cer"] == 0.05
    assert len(loaded["comparison"]) == 3

    code = ocr_bench.main(
        [
            "--output",
            str(output),
            "--configs",
            "multilingual_preprocessed",
            "--replace",
        ]
    )
    assert code == 0
    replaced = json.loads(output.read_text(encoding="utf-8"))
    assert list(replaced["results"]) == ["multilingual_preprocessed"]
    assert replaced["baseline"] is None
