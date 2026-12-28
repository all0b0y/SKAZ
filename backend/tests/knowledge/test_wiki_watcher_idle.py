"""Filesystem hints gate metadata scans. The index must stay correct even when a hint is lost."""

from __future__ import annotations

import os
import time
from pathlib import Path
from unittest.mock import Mock

import pytest

from skaz.knowledge.index.scanner import ScannedPage, read_page
from skaz.knowledge.library.library import Library
from skaz.knowledge.markdown.page import Block, PageDocument, PageMeta
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.wiki import watch
from skaz.knowledge.wiki.watch import WikiWatcher


def page(kb: KnowledgeService, title: str = "Entropy") -> Path:
    page_id = f"pg-{title.lower()}"
    kb.create_page(PageDocument(
        meta=PageMeta(skaz_id=page_id, kind="concept", title=title, language="en"),
        parts=[Block.create("c-e1", "explanation", "Entropy measures disorder.")],
    ))
    record = kb.page_repo.get(page_id)
    assert record
    return kb.library_root / record.rel_path


def edit(path: Path, text: str) -> None:
    with path.open("a", encoding="utf-8") as file:
        file.write(f"\n{text}\n")


def indexed(kb: KnowledgeService, text: str, page_id: str = "pg-entropy") -> bool:
    return any(text in block.text for block in kb.page_repo.blocks(page_id))


@pytest.fixture
def hints(monkeypatch: pytest.MonkeyPatch) -> Mock:
    source = Mock()
    source.healthy.return_value = True
    source.drain.return_value = None
    monkeypatch.setattr(watch, "listen", Mock(return_value=source))
    return source


def test_native_idle_skips_file_stats_and_a_missed_event_is_bounded(
    ready: KnowledgeService, hints: Mock, monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = page(ready)
    watcher = WikiWatcher(ready)
    now = 0.0
    monkeypatch.setattr(watcher, "clock", lambda: now)
    take = Mock(wraps=watcher._take)
    monkeypatch.setattr(watcher, "_take", take)
    assert watcher.check() == 0
    for _ in range(50):
        assert watcher.check() == 0
    assert take.call_count == 1
    edit(path, "Outside edit with no signal")
    now += watch.RECONCILE_S
    assert watcher.check() == 1
    assert take.call_count == 2
    assert indexed(ready, "Outside edit with no signal")
    watcher.close()
    hints.close.assert_called_once()


def test_changed_during_sampling_and_unreadable_file_retry(
    ready: KnowledgeService, hints: Mock, monkeypatch: pytest.MonkeyPatch,
) -> None:
    first = page(ready)
    second = page(ready, "Heat")
    watcher = WikiWatcher(ready)
    assert watcher.check() == 0
    edit(first, "First external change")

    def read(library: Library, path: Path) -> ScannedPage:
        if path == first:
            edit(second, "Saved while the previous tick was running")
        if path == second:
            raise OSError("Temporary read failure")
        return read_page(library, path)

    monkeypatch.setattr(watch, "read_page", read)
    hints.drain.side_effect = [{first.name}, {second.name}, None]
    assert watcher.check() == 1
    assert watcher.check() == 0
    monkeypatch.setattr(watch, "read_page", read_page)
    assert watcher.check() == 1
    assert indexed(ready, "Saved while the previous tick was running", "pg-heat")


def test_failed_scan_does_not_consume_a_signal(
    ready: KnowledgeService, hints: Mock, monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = page(ready)
    watcher = WikiWatcher(ready)
    assert watcher.check() == 0
    edit(path, "Still waiting to be indexed")
    hints.drain.side_effect = [{path.name}, None]
    with monkeypatch.context() as patch:
        patch.setattr(watcher, "_take", Mock(side_effect=PermissionError))
        with pytest.raises(PermissionError):
            watcher.check()
    assert watcher.check() == 1
    assert indexed(ready, "Still waiting to be indexed")


def test_root_disappearing_preserves_index_and_rearms_after_return(
    ready: KnowledgeService, hints: Mock,
) -> None:
    path = page(ready)
    watcher = WikiWatcher(ready)
    root = ready.library_root
    assert watcher.check() == 0
    moved = root.rename(root.with_name("Moved"))
    assert watcher.check() == 0
    hints.close.assert_called_once()
    assert ready.page_repo.get("pg-entropy") is not None
    edit(moved / path.relative_to(root), "Edited while disconnected")
    moved.rename(root)
    assert watcher.check() == 1
    assert indexed(ready, "Edited while disconnected")
    watcher.close()
    assert hints.close.call_count == 2


def test_unavailable_notifications_fall_back_to_each_tick(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = page(ready)
    start = Mock(return_value=None)
    monkeypatch.setattr(watch, "listen", start)
    watcher = WikiWatcher(ready)
    assert watcher.check() == 0
    edit(path, "Edit with no native support")
    assert watcher.check() == 1
    path.unlink()
    assert watcher.check() == 1
    assert ready.page_repo.get("pg-entropy") is None
    start.assert_called_once()


def test_dead_emitter_immediately_restores_polling(ready: KnowledgeService, hints: Mock) -> None:
    path = page(ready)
    watcher = WikiWatcher(ready)
    assert watcher.check() == 0
    hints.healthy.return_value = False
    edit(path, "Written before the emitter stopped")
    assert watcher.check() == 1
    hints.close.assert_called_once()
    assert indexed(ready, "Written before the emitter stopped")


def test_real_notifications_detect_atomic_save_and_clean_up(ready: KnowledgeService) -> None:
    path = page(ready)
    watcher = WikiWatcher(ready)
    try:
        assert watcher.check() == 0
        source = watcher._events
        if source is None:
            pytest.skip("No native notifications available on this filesystem")
        assert source.healthy()
        old = path.stat()
        temporary = path.with_suffix(".tmp")
        temporary.write_bytes(path.read_bytes().replace(b"disorder", b"movement"))
        os.utime(temporary, ns=(old.st_atime_ns, old.st_mtime_ns))
        temporary.replace(path)
        timeout = time.monotonic() + 5.0
        while not watcher.check():
            assert source.healthy()
            assert time.monotonic() < timeout
            time.sleep(0.05)
        assert indexed(ready, "movement")
        root = ready.library_root
        moved = root.rename(root.with_name("Moved"))
        try:
            assert watcher.check() == 0
            assert not source.healthy()
            edit(moved / path.relative_to(root), "Edited while watches were detached")
        finally:
            moved.rename(root)
        assert watcher.check() == 1
        assert indexed(ready, "Edited while watches were detached")
        replacement = watcher._events
        assert replacement is not None and replacement.healthy()
    finally:
        watcher.close()
    assert not replacement.healthy()


def test_foreign_library_at_same_path_never_gets_attached_or_indexed(
    ready: KnowledgeService, hints: Mock, monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = page(ready)
    start = Mock(return_value=hints)
    monkeypatch.setattr(watch, "listen", start)
    watcher = WikiWatcher(ready)
    root = ready.library_root
    assert watcher.check() == 0
    moved = root.rename(root.with_name("Moved"))
    Library.create(root)
    assert watcher.check() == 0
    assert watcher.check() == 0
    start.assert_called_once()
    hints.close.assert_called_once()
    assert ready.page_repo.get("pg-entropy") is not None
    root.rename(root.with_name("Other"))
    edit(moved / path.relative_to(root), "Edited while disconnected")
    moved.rename(root)
    assert watcher.check() == 1
    assert start.call_count == 2


def test_disappearing_root_during_sample_does_not_commit_a_false_baseline(
    ready: KnowledgeService, hints: Mock, monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = page(ready)
    watcher = WikiWatcher(ready)
    root = ready.library_root
    assert watcher.check() == 0
    moved = root.with_name("Moved")
    hints.drain.return_value = set()

    def move_during_sample(directory: Path) -> watch.Snapshot:
        directory.rename(moved)
        return {}

    with monkeypatch.context() as patch:
        patch.setattr(watcher, "_take", move_during_sample)
        assert watcher.check() == 0
    assert ready.page_repo.get("pg-entropy") is not None
    (moved / path.relative_to(root)).unlink()
    moved.rename(root)
    assert watcher.check() == 1
    assert ready.page_repo.get("pg-entropy") is None


def test_rename_with_transient_read_failure_keeps_the_original_index_entry(
    ready: KnowledgeService, hints: Mock, monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = page(ready)
    watcher = WikiWatcher(ready)
    assert watcher.check() == 0
    target = path.rename(path.with_name("Updated.md"))
    hints.drain.side_effect = [{target.name}, None]
    with monkeypatch.context() as patch:
        patch.setattr(watch, "read_page", Mock(side_effect=OSError))
        assert watcher.check() == 0
    assert ready.page_repo.get("pg-entropy") is not None
    assert watcher.check() == 1
    record = ready.page_repo.get("pg-entropy")
    assert record and record.rel_path.endswith("Updated.md")


def test_first_background_tick_covers_startup_edits(ready: KnowledgeService, hints: Mock) -> None:
    path = page(ready)
    old = page(ready, "Heat")
    watcher = WikiWatcher(ready)
    edit(path, "Changed before notifications were active")
    old.unlink()
    assert watcher.check() == 2
    assert indexed(ready, "Changed before notifications were active")
    assert ready.page_repo.get("pg-heat") is None


def test_packaged_without_watchdog_falls_back_without_logging_paths(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture,
) -> None:
    import sys

    from skaz.knowledge.wiki.watch_events import listen

    monkeypatch.setitem(sys.modules, "watchdog.events", None)
    assert listen([tmp_path]) is None
    assert "using polling" in caplog.text
    assert str(tmp_path) not in caplog.text


def test_partial_observer_start_failure_stops_emitters(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture,
) -> None:
    from watchdog import observers

    from skaz.knowledge.wiki.watch_events import listen

    observer = Mock()
    monkeypatch.setattr(type(observer), "__module__", "watchdog.observers.inotify")
    monkeypatch.setattr(observers, "Observer", Mock(return_value=observer))
    observer.start.side_effect = PermissionError(str(tmp_path))
    observer.is_alive.return_value = False
    assert listen([tmp_path]) is None
    observer.stop.assert_called_once()
    observer.join.assert_not_called()
    assert str(tmp_path) not in caplog.text


def test_persistent_read_error_backs_off_without_blocking_a_separate_deletion(
    ready: KnowledgeService, hints: Mock, monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = page(ready)
    other = page(ready, "Heat")
    watcher = WikiWatcher(ready)
    now = 0.0
    monkeypatch.setattr(watcher, "clock", lambda: now)
    assert watcher.check() == 0
    edit(path, "Cloud placeholder eventually synced")
    other.unlink()
    hints.drain.side_effect = [{path.name, other.name}] + [None] * 60
    with monkeypatch.context() as patch:
        failed = Mock(side_effect=OSError)
        patch.setattr(watch, "read_page", failed)
        assert watcher.check() == 1
        assert ready.page_repo.get("pg-heat") is None
        for _ in range(50):
            assert watcher.check() == 0
        assert failed.call_count == 2  # the initial attempt and one immediate retry
    now += watch.RECONCILE_S
    assert watcher.check() == 1
    assert indexed(ready, "Cloud placeholder eventually synced")
