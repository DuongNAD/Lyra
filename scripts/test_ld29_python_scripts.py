"""Offline unit tests for LD29-03, LD29-04 (fetch-wake-public-corpus.py) and LD29-08 (verify_llm_router.py)."""

from __future__ import annotations

import importlib.util
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent


def load_module(name: str, file_path: Path):
    spec = importlib.util.spec_from_file_location(name, file_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


FETCH_CORPUS = load_module(
    "fetch_wake_public_corpus", REPO_ROOT / "scripts" / "fetch-wake-public-corpus.py"
)
VERIFY_ROUTER = load_module(
    "verify_llm_router", REPO_ROOT / "scripts" / "legacy" / "verify_llm_router.py"
)


class TestLd29FetchWakePublicCorpus(unittest.TestCase):
    def test_ld29_03_load_manifest_rejects_traversal_dataset_id(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            manifest_path = Path(tmp) / "manifest.json"
            manifest_path.write_text(
                json.dumps(
                    {
                        "schema_version": 1,
                        "datasets": [
                            {
                                "id": "../escaped",
                                "repo_id": "org/ds",
                                "revision": "a" * 40,
                                "license": "cc-by-4.0",
                                "commercial_use": True,
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            with self.assertRaises(RuntimeError):
                FETCH_CORPUS.load_manifest(manifest_path)

    def test_ld29_03_fixture_records_rejects_audio_path_escaping_root(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            outside_wav = base / "outside.wav"
            outside_wav.write_bytes(b"RIFF")
            fixture_root = base / "fixture"
            fixture_root.mkdir()
            (fixture_root / "records.jsonl").write_text(
                json.dumps(
                    {
                        "dataset_id": "safe_ds",
                        "split": "train",
                        "group": "g1",
                        "text": "hello",
                        "audio_path": "../outside.wav",
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            with self.assertRaises(RuntimeError):
                list(FETCH_CORPUS.fixture_records(fixture_root))

    def test_ld29_03_parquet_records_rejects_local_root_escape(self) -> None:
        fake_pyarrow = types.ModuleType("pyarrow")
        fake_pq = types.ModuleType("pyarrow.parquet")
        fake_pq.ParquetFile = lambda _p: (_ for _ in ()).throw(AssertionError("should fail before opening"))
        fake_pyarrow.parquet = fake_pq
        fake_hf = types.ModuleType("huggingface_hub")
        fake_hf.hf_hub_download = lambda **_kw: ""

        with tempfile.TemporaryDirectory() as tmp:
            local_root = Path(tmp) / "parquet_root"
            local_root.mkdir()
            outside_file = Path(tmp) / "secret.parquet"
            outside_file.write_bytes(b"PAR1")

            dataset = {
                "id": "safe_ds",
                "repo_id": "..",
                "revision": "a" * 40,
                "split_strategy": "native",
                "text_field": "text",
                "group_field": "group",
                "max_samples": {"train": 1, "validation": 0, "test": 0},
                "parquet_files": {"train": ["secret.parquet"], "validation": [], "test": []},
            }
            with mock.patch.dict(
                sys.modules,
                {"pyarrow": fake_pyarrow, "pyarrow.parquet": fake_pq, "huggingface_hub": fake_hf},
            ):
                with self.assertRaises(RuntimeError):
                    list(FETCH_CORPUS.parquet_records(dataset, local_root))

    def test_ld29_03_import_records_rejects_unsafe_dataset_id_output_escape(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "out"
            out_dir.mkdir()
            bad_id = "../escaped"
            datasets = {
                bad_id: {
                    "id": bad_id,
                    "repo_id": "org/ds",
                    "revision": "a" * 40,
                    "license": "cc-by-4.0",
                }
            }
            records = [
                {
                    "dataset_id": bad_id,
                    "split": "train",
                    "group": "g1",
                    "text": "hello",
                    "audio_bytes": b"dummy",
                }
            ]
            with mock.patch.object(FETCH_CORPUS, "canonical_wav", return_value=b"RIFFWAVE"):
                with self.assertRaises(RuntimeError):
                    FETCH_CORPUS.import_records(records, datasets, out_dir, "lyra")

    def test_ld29_04_huggingface_records_stops_when_all_hash_budgets_filled(self) -> None:
        consumed = 0

        class FakeStream:
            def cast_column(self, _col: str, _audio: object) -> "FakeStream":
                return self

            def __iter__(self):
                nonlocal consumed
                for idx in range(10_000):
                    consumed += 1
                    yield {
                        "group": f"speaker-{idx}",
                        "text": f"sample {idx}",
                        "audio": {"path": f"a_{idx}.wav", "bytes": b"123"},
                    }

        fake_datasets = types.ModuleType("datasets")
        fake_datasets.Audio = lambda decode=False: {"decode": decode}
        fake_datasets.load_dataset = lambda *args, **kwargs: FakeStream()

        manifest = {
            "datasets": [
                {
                    "id": "musan_noise",
                    "format": "hf_dataset",
                    "repo_id": "org/musan",
                    "revision": "a" * 40,
                    "split_strategy": "hash",
                    "text_field": "text",
                    "group_field": "group",
                    "max_samples": {"train": 1, "validation": 1, "test": 1},
                }
            ]
        }

        with mock.patch.dict(sys.modules, {"datasets": fake_datasets}):
            items = list(FETCH_CORPUS.huggingface_records(manifest))

        self.assertEqual(len(items), 3)
        self.assertEqual({item["split"] for item in items}, {"train", "validation", "test"})
        self.assertLess(
            consumed,
            500,
            f"LD29-04: huggingface_records tiêu thụ {consumed}/10000 phần tử thay vì dừng ngay khi đủ 3 split",
        )


class TestLd29VerifyLlmRouter(unittest.TestCase):
    def test_ld29_08_resolve_paths_points_to_repo_root_and_honors_cargo_target_dir(self) -> None:
        self.assertTrue(
            hasattr(VERIFY_ROUTER, "resolve_paths"),
            "LD29-08: verify_llm_router.py phải tách hàm resolve_paths(script_file, env)",
        )
        script_file = REPO_ROOT / "scripts" / "legacy" / "verify_llm_router.py"
        project_root, binary_path, model_path = VERIFY_ROUTER.resolve_paths(
            script_file,
            {"CARGO_TARGET_DIR": str(REPO_ROOT / "custom-target")},
        )
        self.assertEqual(project_root, REPO_ROOT)
        self.assertEqual(binary_path.parent, REPO_ROOT / "custom-target" / "debug")
        self.assertNotIn("liva-ai-engine", model_path.parts)
        self.assertIn("models", model_path.parts)


if __name__ == "__main__":
    unittest.main()
