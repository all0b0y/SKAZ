"""One SQLite connection behind a lock, in the same shape as the legacy ``db.Database``.

Deliberately not a subclass: the legacy class executes the legacy schema.
"""
from __future__ import annotations

import sqlite3
import threading
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from pathlib import Path

from ..index.keys import matches_identifiers, search_key
from .schema import MODULES, SchemaModule, applied_versions, apply_schemas, library_search


def _fold(value: object) -> str | None:
    return search_key(value) if isinstance(value, str) else None

KNOWLEDGE_DB_NAME = "knowledge.sqlite3"
#: SQLite INTEGER is 64-bit signed: API cursors and numbers bound to queries stay at or under it.
MAX_DB_INT = 2**63 - 1


class KnowledgeDatabase:
    def __init__(self, path: Path | str, *, modules: Sequence[SchemaModule] = MODULES) -> None:
        self._lock = threading.RLock()
        self._reader = threading.local()
        self._path = Path(path).absolute() if path != ":memory:" else None
        self._group = False
        if path != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        self._connection = sqlite3.connect(str(path), check_same_thread=False)
        self._connection.row_factory = sqlite3.Row
        self._connection.create_function("skaz_fold", 1, _fold, deterministic=True)
        self._connection.create_function("skaz_identifiers", 2, matches_identifiers, deterministic=True)
        try:
            with self._lock:
                self._connection.execute("PRAGMA journal_mode=WAL")
                self._connection.execute("PRAGMA synchronous=FULL")
                self._connection.execute("PRAGMA fullfsync=ON")
                self._connection.execute("PRAGMA foreign_keys=ON")
                apply_schemas(self._connection, modules)
                self._connection.commit()
        except BaseException:
            self._connection.close()
            raise

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        """Join a group of repository writes into one durable, rollback-capable commit."""
        with self.write() as connection:
            if self._group:
                raise RuntimeError("Nested library transaction")
            connection.execute("BEGIN IMMEDIATE")
            self._group = True
            try:
                yield connection
            finally:
                self._group = False

    @contextmanager
    def write(self) -> Iterator[sqlite3.Connection]:
        with self._lock:
            if self._group:
                yield self._connection
                return
            try:
                yield self._connection
                self._connection.commit()
            except BaseException:
                self._connection.rollback()
                raise

    @contextmanager
    def write_rebuildable(self) -> Iterator[sqlite3.Connection]:
        """A write to index tables that the startup scan rebuilds from the library files.

        Committed without the full disk flush (``synchronous=NORMAL`` in WAL mode):
        a power loss can only lose index rows the next scan re-creates, never a
        file. Service tables (not rebuilt from files) must use ``write``.
        """
        with self._lock:
            if self._group:
                yield self._connection
                return
            self._connection.execute("PRAGMA synchronous=NORMAL")
            try:
                with self.write() as connection:
                    yield connection
            finally:
                self._connection.execute("PRAGMA synchronous=FULL")

    @contextmanager
    def beside(self, path: Path) -> Iterator[None]:
        """Another database of this schema, attached as ``shelf`` to move rows between the two.

        Foreign keys are off meanwhile, so rows move as they are and nothing cascades: the caller
        settles the links before it commits. Outside a transaction only (SQLite ignores both there).
        """
        with self._lock:
            self._connection.execute("ATTACH DATABASE ? AS shelf", (str(path),))
            try:
                self._connection.execute("PRAGMA foreign_keys=OFF")
                yield
            finally:
                self._connection.execute("PRAGMA foreign_keys=ON")
                self._connection.execute("DETACH DATABASE shelf")

    @contextmanager
    def search_reader(self, stopped: threading.Event) -> Iterator[None]:
        """One read-only WAL snapshot for this worker, including nested repository reads.

        A slow ranker or filesystem check must not own the library lock. Only this connection
        watches the cancellation flag. Never interrupt the shared connection or another chat.
        """
        if self._path is None:
            yield
            return
        conn = sqlite3.connect(self._path.as_uri() + "?mode=ro", uri=True)
        try:
            conn.row_factory = sqlite3.Row
            conn.create_function("skaz_fold", 1, _fold, deterministic=True)
            conn.create_function("skaz_identifiers", 2, matches_identifiers, deterministic=True)
            library_search.register(conn)
            conn.set_progress_handler(stopped.is_set, 1000)
            conn.execute("BEGIN")
            self._reader.current = conn, stopped
            yield
        finally:
            self._reader.current = None
            conn.close()

    @contextmanager
    def read(self) -> Iterator[sqlite3.Connection]:
        if current := getattr(self._reader, "current", None):
            conn, stopped = current
            if stopped.is_set():
                raise sqlite3.OperationalError("Search stopped")
            yield conn
            return
        with self._lock:
            yield self._connection

    def schema_versions(self) -> dict[str, int]:
        with self._lock:
            return applied_versions(self._connection)

    def close(self, *, timeout: float | None = None) -> bool:
        """Close once no statement runs; ``False`` (left open) if one still ran after ``timeout`` s."""
        if not self._lock.acquire(timeout=-1 if timeout is None else timeout):
            return False
        try:
            self._connection.close()
        finally:
            self._lock.release()
        return True
