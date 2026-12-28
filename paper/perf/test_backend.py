"""Small integration cases for the corpus and sampler. No absolute CI time thresholds."""

import asyncio
import io
import os
import sys
import tempfile
from pathlib import Path

import pytest
from pypdf import PdfReader

if __package__:
    from .backend import bench, compatibility, text_pdf
    from .darwin_usage import process_usage
    from .library_seed import Size, prepare, temporary_dirs
else:
    from backend import bench, compatibility, text_pdf
    from darwin_usage import process_usage
    from library_seed import Size, prepare, temporary_dirs

from skaz.knowledge.service import KnowledgeService


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS libproc")
def test_darwin_counter_monotonic() -> None:
    """[perf:C13] Inspect only this observer process."""
    first = process_usage(os.getpid())
    second = process_usage(os.getpid())
    assert first is not None and second is not None
    assert first.footprint_mib > 0
    assert second.idle_wakeups >= first.idle_wakeups
    assert second.interrupt_wakeups >= first.interrupt_wakeups


def test_reject_profile_outside_temp() -> None:
    with pytest.raises(ValueError):
        temporary_dirs(Path("/"), Path("/"))


def test_text_pdf_marker_on_last_page() -> None:
    marker = "fieldprobeabc123"
    reader = PdfReader(io.BytesIO(text_pdf(marker)))
    assert len(reader.pages) == 100
    assert marker not in reader.pages[0].extract_text()
    assert marker in reader.pages[-1].extract_text()


def test_reference_and_stress_counts() -> None:
    assert Size.profile(False) == Size(1_000, 10_000, 25_000, 200, 300)
    assert Size.profile(True) == Size(1_000, 50_000, 1_000_000, 200, 300)


def test_common_routes_use_separate_profiles() -> None:
    size = Size(materials=40, pages=64, fragments=160, chats=40, messages=8)
    report = asyncio.run(compatibility(1, size))
    assert report["counts"] == vars(size)
    for key in ("P29.materials", "P29.wiki", "P29.chats", "P30.write", "P31"):
        assert len(report["samples"][key]) == 1
        assert min(report["samples"][key + ".sql"]) > 0


def test_disposable_corpus_and_sampler() -> None:
    # All topics must occur. The 720 time-coded segments are present even in
    # this short corpus so duration and saved moments are checked on restart.
    size = Size(materials=18, pages=32, fragments=760, chats=4, messages=8)
    with tempfile.TemporaryDirectory(prefix="skaz-paper-") as directory:
        base = Path(directory).resolve()
        data = base / "data"
        documents = base / "Documents"
        documents.mkdir()
        kb = KnowledgeService(data, documents_dir=documents, documents_sandbox=documents)
        try:
            kb.connect(None)
            root = kb.require().root
        finally:
            kb.close()
        assert prepare(data, root, size) == vars(size)
        with pytest.raises(ValueError, match="fresh library"):
            prepare(data, root, size)
        metrics = asyncio.run(bench(data, root, size, rounds=1))
        for key in ("P29.materials", "P29.wiki", "P29.chats", "P30.write", "P31", "P35.catalog",
                    "P35.pdf100", "C07", "C08.cores", "C08.worker_cores", "P31.peak_rss_mib"):
            assert len(metrics[key]) == 1
            assert metrics[key][0] > 0
        assert min(metrics["P31.sql"]) > 0
        assert min(metrics["P31.lock_ms"]) >= 0
