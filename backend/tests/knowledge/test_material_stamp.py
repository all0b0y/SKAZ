"""Same-sized edits can fall within a single filesystem clock tick."""
from __future__ import annotations

import os
from pathlib import Path
from time import time_ns
from typing import Any

import pytest

from skaz.knowledge.library import library
from skaz.knowledge.library.library import INBOX_ID, material_stamp
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.service import KnowledgeService


def test_same_stamp_edit_survives_an_unreadable_scan_and_restart(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    created = ready.create_material(INBOX_ID, "Talk", "text", [FragmentInput(text="oldword")])
    mid, source = created.manifest.id, created.source_path
    before = source.stat()
    source.write_text(source.read_text().replace("oldword", "newword"))
    stat = Path.stat
    original_open = Path.open

    def frozen(path: Path, *, follow_symlinks: bool = True) -> os.stat_result:
        return before if path == source else stat(path, follow_symlinks=follow_symlinks)

    def unavailable(path: Path, *args: Any, **kwargs: Any) -> Any:
        if path == source:
            raise OSError("source still syncing")
        return original_open(path, *args, **kwargs)

    monkeypatch.setattr(Path, "stat", frozen)
    monkeypatch.setattr(library, "time_ns", lambda: before.st_ctime_ns + 5_000_000_000)
    assert material_stamp(created.directory, source) == created.stamp
    with monkeypatch.context() as syncing:
        syncing.setattr(Path, "open", unavailable)
        ready.rescan()
    assert ready.material(mid).fragments[0].text == "oldword"
    assert ready.search("oldword").fragments and not ready.search("newword").fragments
    data, docs = ready.data_dir, ready.documents_dir
    ready.close()
    reopened = KnowledgeService(data, documents_dir=docs, documents_sandbox=docs)
    try:
        reopened.start()
        assert reopened.material(mid).fragments[0].text == "newword"
        assert reopened.search("newword").fragments and not reopened.search("oldword").fragments
    finally:
        reopened.close()


def test_only_reads_pending_sources_until_one_stable_verification(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    first = ready.create_material(INBOX_ID, "First", "text", [FragmentInput(text="one")])
    clock = first.source_path.stat().st_ctime_ns
    monkeypatch.setattr(library, "time_ns", lambda: clock)
    original_open = Path.open
    reads: list[Path] = []

    def watched(path: Path, *args: Any, **kwargs: Any) -> Any:
        nonlocal clock
        if path.suffix == ".md" and path.parent.parent == first.directory.parent:
            reads.append(path)
            # The first read started within the same tick, even if it finished later.
            clock += 5_000_000_000
        return original_open(path, *args, **kwargs)

    with monkeypatch.context() as tracked:
        tracked.setattr(Path, "open", watched)
        ready.rescan()
        ready.rescan()
        assert reads == [first.source_path, first.source_path]
        reads.clear()
        ready.rescan()
        assert not reads

    # A later addition never makes the scanner reread the settled source.
    clock = time_ns()
    second = ready.create_material(INBOX_ID, "Second", "text", [FragmentInput(text="two")])
    clock = second.source_path.stat().st_ctime_ns + 5_000_000_000
    monkeypatch.setattr(Path, "open", watched)
    ready.rescan()
    assert reads == [second.source_path]
    reads.clear()
    ready.rescan()
    assert not reads
