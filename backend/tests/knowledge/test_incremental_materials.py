"""Real files, SQLite and service restarts; count processed sources, not scan calls."""
from __future__ import annotations

import os
import sqlite3
from pathlib import Path

import pytest

from skaz.knowledge.index import indexer
from skaz.knowledge.index.scanner import ScannedMaterial
from skaz.knowledge.library.library import INBOX_ID, Library, MaterialFiles
from skaz.knowledge.markdown.source import Fragment, FragmentInput
from skaz.knowledge.service import KnowledgeService


def test_reopen_reads_only_the_changed_material(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch
) -> None:
    items = [ready.create_material(INBOX_ID, f'Lecture {i}', 'recording', [
        FragmentInput(text=f'original {i}', start_ms=111, end_ms=900)]) for i in range(3)]
    docs, data = ready.documents_dir, ready.data_dir
    ready.close()
    reads: list[str] = []
    writes: list[str] = []
    load, put = Library.load_material, indexer._put_material

    def track_load(self: Library, directory: Path, folder_id: str) -> MaterialFiles:
        reads.append(directory.name)
        return load(self, directory, folder_id)

    def track_write(conn: sqlite3.Connection, material: ScannedMaterial) -> None:
        writes.append(material.files.manifest.id)
        put(conn, material)

    monkeypatch.setattr(Library, 'load_material', track_load)
    monkeypatch.setattr(indexer, '_put_material', track_write)
    first = items[0]
    for edit in (False, True):
        if edit:
            # Even with the old mtime restored, replacing/editing a same-sized file is noticed.
            path = first.source_path
            before = path.stat()
            path.write_text(path.read_text().replace('original 0', 'modified 0'))
            os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
        kb = KnowledgeService(data, documents_dir=docs, documents_sandbox=docs)
        try:
            kb.start()
            assert reads == ([first.title] if edit else [])
            assert writes == ([first.manifest.id] if edit else [])
            row, = kb.material(first.manifest.id).fragments
            assert (row.seg, row.start_ms, row.text) == (1, 111, 'modified 0' if edit else 'original 0')
        finally:
            kb.close()


def test_interrupted_rescan_keeps_old_text_and_fts_together(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch
) -> None:
    files = ready.create_material(
        INBOX_ID, "Lecture", "text", [FragmentInput(text="oldword"), FragmentInput(text="oldsecond")]
    )
    path: Path = files.source_path
    path.write_text(path.read_text().replace('oldword', 'newword').replace('oldsecond', 'newsecond'))
    mid = files.manifest.id
    insert = indexer._insert_fragment

    def interrupted(conn: sqlite3.Connection, material_id: str, ordinal: int, fragment: Fragment) -> None:
        if material_id == mid and ordinal == 2:
            raise RuntimeError('interrupted before commit')
        insert(conn, material_id, ordinal, fragment)

    with monkeypatch.context() as m:
        m.setattr(indexer, '_insert_fragment', interrupted)
        with pytest.raises(RuntimeError, match='before commit'):
            ready.rescan()
    assert [(f.seg,f.text) for f in ready.material(mid).fragments] == [(1,'oldword'),(2,'oldsecond')]
    assert [x.seg for x in ready.search('oldword').fragments] == [1]
    assert not ready.search('newword').fragments
    ready.rescan()
    assert [(f.seg,f.text) for f in ready.material(mid).fragments] == [(1,'newword'),(2,'newsecond')]
    assert [x.seg for x in ready.search('newsecond').fragments] == [2]
