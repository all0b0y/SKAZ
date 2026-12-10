"""QA E9: one unreadable entry (an iCloud placeholder still syncing) never takes the library down.

iCloud Drive can bring a just-deleted folder back as a dataless placeholder whose ``.skaz``
answers every read with ``EDEADLK``. The scan and every write used to read all folder markers
and let that error through: the whole library became unavailable / write-blocked. Now such an
entry is left out (the index keeps what it had there), the user is told once, and the scan
runs again later.
"""
from __future__ import annotations

import errno
import time
from pathlib import Path
from shutil import copytree
from typing import Any

import pytest

from skaz.knowledge import service as service_module
from skaz.knowledge.library import fsio
from skaz.knowledge.library import library as library_module
from skaz.knowledge.library.fsio import os_error_reason
from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.service import UNREADABLE_KIND, KnowledgeService


class Placeholders:
    """Paths that answer reads like an iCloud placeholder still downloading (``EDEADLK``)."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.paths: set[Path] = set()
        self.material_reads: list[Path] = []
        real = fsio.read_json

        def read_json(path: Path) -> Any:
            if path.name == "material.json":
                self.material_reads.append(path)
            if any(path == ghost or ghost in path.parents for ghost in self.paths):
                raise OSError(errno.EDEADLK, "Resource deadlock avoided", str(path))
            return real(path)

        monkeypatch.setattr(library_module, "read_json", read_json)


@pytest.fixture
def placeholders(monkeypatch: pytest.MonkeyPatch) -> Placeholders:
    return Placeholders(monkeypatch)


def ghost_folder(kb: KnowledgeService, name: str = "Eps1") -> Path:
    """``Materials/<name>/.skaz/folder.json`` exists but can't be read (a resurrected placeholder)."""
    path = kb.library_root / "Materials" / name / ".skaz"
    path.mkdir(parents=True)
    (path / "folder.json").write_text('{"id": "fld-ghost", "system": false, "created_at": "x"}')
    return path.parent


def text(kb: KnowledgeService, folder_id: str, title: str) -> str:
    return kb.create_material(folder_id, title, "text", [FragmentInput(text=f"{title} body.")]).manifest.id


def notices(kb: KnowledgeService) -> list[Any]:
    return [item for item in kb.notifications() if item.kind == UNREADABLE_KIND]


def test_placeholder_folder_is_skipped_library_stays_ready_and_writable(
        ready: KnowledgeService, placeholders: Placeholders) -> None:
    keep = text(ready, INBOX_ID, "Keep")
    placeholders.paths.add(ghost_folder(ready))
    ready.rescan()
    view = ready.view()
    assert view.state == "ready", view.reason
    assert [m.id for m in ready.materials()] == [keep]
    assert ready.unreadable == ("Materials/Eps1",)
    # Every kind of write that used to answer 503 "Resource deadlock avoided" works.
    folder = ready.create_folder("Eps 2")
    moved = text(ready, folder.id, "Second")
    ready.rename_folder(folder.id, "Eps 3")
    assert {m.id for m in ready.materials()} == {keep, moved}
    # The user is told what was left out, once, naming the folder.
    [notice] = notices(ready)
    assert "iCloud is still syncing" in notice.title and "Materials/Eps1" in notice.body
    ready.rescan()
    assert len(notices(ready)) == 1


def test_real_permission_denied_folder_is_skipped_too(ready: KnowledgeService) -> None:
    keep = text(ready, INBOX_ID, "Keep")
    marker_dir = ghost_folder(ready, "Locked") / ".skaz"
    marker_dir.chmod(0)
    try:
        ready.rescan()
        assert ready.view().state == "ready"
        assert [m.id for m in ready.materials()] == [keep]
        assert ready.unreadable == ("Materials/Locked",)
        assert ready.create_folder("Another").name == "Another"
    finally:
        marker_dir.chmod(0o755)


def test_reopen_with_a_placeholder_is_ready_not_unavailable(
        ready: KnowledgeService, placeholders: Placeholders, kb_config: Any) -> None:
    keep = text(ready, INBOX_ID, "Keep")
    placeholders.paths.add(ghost_folder(ready))
    ready.close()
    again = KnowledgeService(kb_config.data_dir, documents_dir=kb_config.documents_dir,
                             documents_sandbox=kb_config.documents_sandbox)
    try:
        again.start()
        assert again.view().state == "ready", again.view().reason
        assert [m.id for m in again.materials()] == [keep]
    finally:
        again.close()


def test_indexed_folder_that_turns_unreadable_keeps_its_materials_then_returns(
        ready: KnowledgeService, placeholders: Placeholders) -> None:
    folder = ready.create_folder("Lectures")
    first = text(ready, folder.id, "One")
    other = text(ready, INBOX_ID, "Other")
    hits_before = [hit.material_id for hit in ready.search("One").fragments]
    path = ready.library_root / "Materials" / "Lectures"
    placeholders.paths.add(path)
    ready.rescan()
    # Nothing indexed under the unreadable folder is dropped (an incomplete walk never shrinks).
    assert {m.id for m in ready.materials()} == {first, other}
    assert ready.folder_repo.get(folder.id) is not None
    assert [hit.material_id for hit in ready.search("One").fragments] == hits_before == [first]
    # Too early: no retry. After the interval the scan runs again and the folder is back.
    assert not ready.retry_unreadable()
    placeholders.paths.clear()
    later = time.monotonic() + service_module.UNREADABLE_RETRY_S + 1
    ready.clock = lambda: later
    assert ready.retry_unreadable()
    assert ready.unreadable == ()
    assert not ready.retry_unreadable()  # nothing left out: no more scans
    assert {m.id for m in ready.materials()} == {first, other}


def test_unreadable_material_manifest_keeps_the_material(
        ready: KnowledgeService, placeholders: Placeholders) -> None:
    folder = ready.create_folder("Lectures")
    stuck = text(ready, folder.id, "Stuck")
    fine = text(ready, folder.id, "Fine")
    placeholders.paths.add(ready.library_root / "Materials" / "Lectures" / "Stuck" / ".skaz")
    ready.rescan()
    assert ready.view().state == "ready"
    assert {m.id for m in ready.materials()} == {stuck, fine}
    assert ready.unreadable == ("Materials/Lectures/Stuck",)


def test_background_retry_verifies_only_unreadable_paths_and_indexes_edits(
        ready: KnowledgeService, placeholders: Placeholders) -> None:
    folder = ready.create_folder("Lectures")
    stuck = text(ready, folder.id, "Stuck")
    healthy = text(ready, INBOX_ID, "Healthy")
    edited = ready.create_material(INBOX_ID, "Edited", "text", [FragmentInput(text="Previous text.")])
    stuck_dir = ready.library_root / "Materials" / "Lectures" / "Stuck"
    stuck_marker = stuck_dir / ".skaz" / "material.json"
    edited_marker = edited.source_path.parent / ".skaz" / "material.json"
    placeholders.paths.add(stuck_dir)
    ready.rescan()
    assert ready.unreadable == ("Materials/Lectures/Stuck",)
    edited.source_path.write_text(
        edited.source_path.read_text(encoding="utf-8").replace("Previous text.", "Reindexed text."),
        encoding="utf-8",
    )
    placeholders.material_reads.clear()
    ready.clock = lambda: time.monotonic() + service_module.UNREADABLE_RETRY_S + 1

    assert ready.retry_unreadable()
    assert set(placeholders.material_reads) == {stuck_marker, edited_marker}
    assert ready.unreadable == ("Materials/Lectures/Stuck",)
    assert {m.id for m in ready.materials()} == {stuck, healthy, edited.manifest.id}
    assert [hit.material_id for hit in ready.search("Reindexed").fragments] == [edited.manifest.id]
    assert ready.search("Previous").fragments == ()

    placeholders.paths.clear()
    placeholders.material_reads.clear()
    now = ready.clock() + service_module.UNREADABLE_RETRY_S + 1
    ready.clock = lambda: now
    assert ready.retry_unreadable()
    assert placeholders.material_reads == [stuck_marker]
    assert list(ready.unreadable) == []
    assert not ready.retry_unreadable()


def test_background_retry_verifies_child_markers_when_an_unreadable_folder_returns(
        ready: KnowledgeService, placeholders: Placeholders) -> None:
    folder = ready.create_folder("Lectures")
    stuck = text(ready, folder.id, "Stuck")
    healthy = text(ready, INBOX_ID, "Healthy")
    folder_dir = ready.library_root / "Materials" / "Lectures"
    stuck_dir = folder_dir / "Stuck"
    placeholders.paths.add(folder_dir)
    ready.rescan()
    assert ready.unreadable == ("Materials/Lectures",)

    placeholders.paths.clear()
    placeholders.paths.add(stuck_dir)
    placeholders.material_reads.clear()
    ready.clock = lambda: time.monotonic() + service_module.UNREADABLE_RETRY_S + 1
    assert ready.retry_unreadable()
    assert placeholders.material_reads == [stuck_dir / ".skaz" / "material.json"]
    assert ready.unreadable == ("Materials/Lectures/Stuck",)
    assert {m.id for m in ready.materials()} == {stuck, healthy}


def test_a_visible_duplicate_does_not_replace_an_indexed_unreadable_marker(
        ready: KnowledgeService, placeholders: Placeholders) -> None:
    files = ready.create_material(INBOX_ID, "Original", "text", [FragmentInput(text="Original source.")])
    original = files.source_path.parent
    copied = copytree(original, original.with_name("Duplicate"))
    (copied / files.source_path.name).write_text(
        files.source_path.read_text(encoding="utf-8").replace("Original source.", "Duplicate source."),
        encoding="utf-8",
    )
    placeholders.paths.add(original / ".skaz")
    ready.rescan()

    record = ready.material_repo.get(files.manifest.id)
    assert record is not None and record.rel_dir == "Materials/Inbox/Original"
    assert ready.unreadable == ("Materials/Inbox/Original",)
    assert ready.search("Original").fragments[0].material_id == files.manifest.id
    assert ready.search("Duplicate").fragments == ()


def test_materials_root_unreadable_is_still_unavailable(ready: KnowledgeService) -> None:
    keep = text(ready, INBOX_ID, "Keep")
    materials = ready.library_root / "Materials"
    materials.chmod(0)
    try:
        ready.rescan()
        assert ready.view().state == "unavailable"
        assert [m.id for m in ready.materials()] == [keep]
    finally:
        materials.chmod(0o755)


def test_edeadlk_reason_names_the_entry_and_says_icloud(tmp_path: Path) -> None:
    root = tmp_path
    error = OSError(errno.EDEADLK, "Resource deadlock avoided", str(root / "Materials" / "Eps1" / ".skaz"))
    assert os_error_reason(error, root) == "iCloud is still syncing “Materials/Eps1”. Try again in a moment."
    assert os_error_reason(error) == "iCloud is still syncing “Eps1”. Try again in a moment."
    other = OSError(errno.EACCES, "Permission denied", str(root / "Materials"))
    expected = "SKAZ couldn't use the library folder (Materials): Permission denied."
    assert os_error_reason(other, root) == expected
