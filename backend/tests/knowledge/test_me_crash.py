"""Hard stops at real disk boundaries, in disposable per-test SQLite and vaults only."""
from __future__ import annotations

import multiprocessing
import os
from pathlib import Path
from typing import Any
from unittest.mock import patch

import pytest

from skaz.knowledge.me import MeConflict
from skaz.knowledge.me.erasure import Erasure
from skaz.knowledge.me.graph import GraphUnavailable, MeGraphStore
from skaz.knowledge.me.store import MeStore
from skaz.knowledge.me.vault import MeVault
from skaz.knowledge.memory.store import Source, add_fact
from skaz.knowledge.store.database import KnowledgeDatabase

_ABORT = 83
_DAY = "2026-06-24T01:00:00Z"
_INSERT = "INSERT INTO chat_exchanges(chat_id,request_id,asked_at,question,answer) VALUES (?,?,?,?,?)"


def _abrupt_stop(root: Path, point: str, operation: str) -> None:
    database = KnowledgeDatabase(root / "kb.sqlite3")
    graph = MeGraphStore(root / "secrets", database=database)
    previous = graph.open()

    assert previous.legacy_digest and graph._legacy.path.exists()

    def stop(*_args: object) -> None:
        os._exit(_ABORT)

    if point == "purge":
        # A process disappearing between the two unlink calls must not strand a keyless v1.
        unlink = Path.unlink

        def interrupt(path: Path, **kwargs: Any) -> None:
            unlink(path, **kwargs)
            if path in (graph._legacy.key_path, graph._legacy.path):
                stop()

        with patch.object(Path, "unlink", interrupt):
            graph.create(text="New graph entry", area="chat")
        return

    target: object
    if point in {"before_fence", "after_fence"}:
        target, name = graph, "_start_erase" if point == "before_fence" else "_finish_erase"
    elif point == "after_vault_drop":
        target, name = graph, "_write"
    elif point == "before_sql":
        target, name = Erasure, "clear"
    elif point == "before_commit":
        with database.write() as conn:
            assert conn.execute("SELECT count(*) FROM memory_facts").fetchone()[0] == 1
            conn.create_function("stop_here", 0, stop)
            conn.execute("CREATE TEMP TRIGGER cut BEFORE DELETE ON memory_facts "
                         "BEGIN SELECT stop_here(); END")
        graph.erase(previous.revision, operation)
        return
    else:
        unlink = Path.unlink

        def finish(path: Path, **kwargs: Any) -> None:
            if path == graph._erasing and point == "after_commit":
                stop()
            unlink(path, **kwargs)
            if path == graph._erasing and point == "after_fence_drop":
                stop()

        with patch.object(Path, "unlink", finish):
            graph.erase(previous.revision, operation)
        return
    with patch.object(target, name, side_effect=stop):
        graph.erase(previous.revision, operation)


@pytest.mark.parametrize("point", [
    "before_fence", "after_fence", "after_vault_drop", "before_sql", "before_commit",
    "after_commit", "after_fence_drop", "purge",
])
def test_restart_after_actual_process_stop(tmp_path: Path, point: str) -> None:
    directory = tmp_path / "secrets"
    legacy = MeStore(MeVault(directory))
    legacy.update("profile", enabled=False, text="Old graph entry")
    graph = MeGraphStore(directory)
    before = graph.open()
    old_key = graph.vault.key_path.read_bytes()
    operation = os.urandom(16).hex()
    database = KnowledgeDatabase(tmp_path / "kb.sqlite3")
    try:
        with database.write() as conn:
            conn.execute("INSERT INTO chat_threads(id,title,engine,created_at,updated_at) "
                         "VALUES ('thread','Topic','codex',?,?)", (_DAY, _DAY))
            key = conn.execute(_INSERT, ("thread", "old", _DAY, "Old fact", "OK")).lastrowid
            assert key is not None
            add_fact(conn, "fact", "Old fact", [Source(key, "thread", _DAY, "Old fact")])
    finally:
        database.close()
    process = multiprocessing.get_context("spawn").Process(
        target=_abrupt_stop, args=(tmp_path, point, operation),
    )
    process.start()
    process.join(60)
    if process.is_alive():
        process.kill()
        process.join()
        pytest.fail("The child did not reach its interruption point")
    assert process.exitcode == _ABORT
    database = KnowledgeDatabase(tmp_path / "kb.sqlite3")
    try:
        with database.write() as conn:
            new = conn.execute(_INSERT, ("thread", "new", _DAY, "Later", "OK")).lastrowid
        graph = MeGraphStore(directory, database=database)
        after = graph.open()
        assert MeGraphStore(directory, database=database).open() == after
        with database.read() as conn:
            facts = list(conn.execute("SELECT text FROM memory_facts"))
            read = {row[0] for row in conn.execute("SELECT exchange_id FROM memory_read")}
            assert conn.execute("SELECT count(*) FROM chat_exchanges").fetchone()[0] == 2
        if point == "before_fence":
            assert before == after and facts and not read
        elif point == "purge":
            assert facts and len(after.entries) == len(before.entries) + 1
            assert not legacy.vault.path.exists() and not legacy.vault.key_path.exists()
        else:
            assert after.generation != before.generation and after.last_erase == operation
            assert not after.entries and not after.controls.personal and after.controls.enabled
            assert not facts and old_key != graph.vault.key_path.read_bytes()
            assert key in read and new not in read
            later = graph.create(text="Later", area="personal")
            assert later.id in graph.erase(before.revision, operation).entries
            with pytest.raises(MeConflict):
                graph.erase(before.revision)
    finally:
        database.close()


def test_sql_error_before_fence_never_erases_the_vault(tmp_path: Path) -> None:
    database = KnowledgeDatabase(tmp_path / "kb.sqlite3")
    graph = MeGraphStore(tmp_path / "secrets", database=database)
    graph.create(text="Keep until publication", area="chat")
    previous = graph.open()
    database.close()
    with pytest.raises(GraphUnavailable):
        graph.erase(previous.revision)
    assert graph.open() == previous and not graph._erasing.exists()


def test_incomplete_sqlite_read_boundary_retains_fence(tmp_path: Path) -> None:
    database = KnowledgeDatabase(":memory:")
    graph = MeGraphStore(tmp_path / "secrets", database=database)
    try:
        with database.write() as conn:
            conn.execute("INSERT INTO chat_threads(id,title,engine,created_at,updated_at) "
                         "VALUES ('thread','Topic','codex',?,?)", (_DAY, _DAY))
            key = conn.execute(_INSERT, ("thread", "old", _DAY, "Old fact", "OK")).lastrowid
            conn.execute("CREATE TRIGGER omit BEFORE INSERT ON memory_read BEGIN SELECT RAISE(IGNORE); END")
        previous = graph.open()
        with pytest.raises(GraphUnavailable):
            graph.erase(previous.revision)
        assert graph._erasing.exists()
        with database.write() as conn:
            conn.execute("DROP TRIGGER omit")
            new = conn.execute(_INSERT, ("thread", "new", _DAY, "Another", "OK")).lastrowid
        assert not graph.retry().entries
        with database.read() as conn:
            seen = {row[0] for row in conn.execute("SELECT exchange_id FROM memory_read")}
            assert key in seen and new not in seen
    finally:
        database.close()
