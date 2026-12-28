"""Crash recovery for material files and the corresponding SQLite commit.

Before touching a user file, store the undo recipe in the local DB. Temporary
files stay on the same volume, separate from disposable import staging. The
index and the commit marker change together. Recovery never trusts a journal
from the portable library or overwrites an unrelated concurrent edit.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import shutil
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

from ..errors import LibraryUnavailable
from ..store.database import KnowledgeDatabase
from .fsio import fsync_dir, rename_exclusive, write_atomic
from .layout import MATERIAL_MANIFEST, SERVICE_DIR
from .library import Library

_LOG = logging.getLogger(__name__)


def _digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _restore_name(src: Path, dst: Path) -> None:
    if str(src) == str(dst) or not dst.exists():  # Windows Path equality ignores a case-only change.
        return
    if src.exists():
        if not src.samefile(dst):
            raise LibraryUnavailable("Recovery found another file at the old location. Resolve the conflict.")
        os.rename(dst, src)  # Same file, case-only change.
    else:
        rename_exclusive(dst, src)
    fsync_dir(src.parent)
    if src.parent != dst.parent:
        fsync_dir(dst.parent)


class FileChange:
    """One versioned local recovery record, prepared under the library writer lock."""

    def __init__(self, library: Library, db: KnowledgeDatabase, key: str | None = None):
        self.library = library
        self.db = db
        self.key = key or uuid4().hex
        self.area = library.root / SERVICE_DIR / "material-changes" / self.key
        self.ops: list[dict[str, str]] = []
        self.backups: list[tuple[Path, bytes]] = []
        self.prepared = False

    def _path(self, path: str) -> Path:
        target = self.library.root / path
        if not target.resolve().is_relative_to(self.library.root.resolve()) or target.is_symlink():
            raise LibraryUnavailable("Cannot recover through a link outside the library.")
        return target

    def remove(self, path: Path) -> Path:
        aside = self.area / str(len(self.ops))
        self.ops.append({"kind": "remove", "path": self.library.relative(path),
                         "other": self.library.relative(aside)})
        return aside

    def publish(self, path: Path, data: bytes) -> Path:
        """Stage a new file for an exclusive rename. Only our published bytes can be rolled back."""
        staged = self.area / str(len(self.ops))
        self.ops.append({"kind": "publish", "path": self.library.relative(path),
                         "other": self.library.relative(staged), "new": _digest(data)})
        self.backups.append((staged, data))
        return staged

    def rewrite(self, path: Path, original: bytes, updated: bytes) -> None:
        backup = self.area / str(len(self.ops))
        self.ops.append({"kind": "rewrite", "path": self.library.relative(path),
                         "other": self.library.relative(backup),
                         "old": _digest(original), "new": _digest(updated)})
        self.backups.append((backup, original))

    def before_move(
        self, source: Path, target: Path, old_name: str, new_name: str, manifest: bytes,
    ) -> None:
        """The library has resolved collisions but has not made its first rename yet."""
        self.ops.append({"kind": "move", "path": self.library.relative(source),
                         "other": self.library.relative(target), "old": old_name, "new": new_name})
        if old_name:
            self.rewrite(target / MATERIAL_MANIFEST, (source / MATERIAL_MANIFEST).read_bytes(), manifest)
        self.prepare()

    def prepare(self) -> None:
        for op in self.ops:
            self._path(op["path"])
            self._path(op["other"])
        self._path(self.library.relative(self.area))
        payload = json.dumps({"version": 1, "ops": self.ops})
        with self.db.write() as conn:
            conn.execute("INSERT INTO material_changes(library_id,id,payload) VALUES(?,?,?)",
                         (self.library.library_id, self.key, payload))
        self.prepared = True
        # The record precedes even the backup writes, so a crash while
        # preparing a batch cannot orphan copies of private wiki pages.
        self.area.mkdir(parents=True)
        fsync_dir(self.area.parent)
        fsync_dir(self.area.parent.parent)
        for backup, original in self.backups:
            write_atomic(backup, original)
        # A missing staged file means "published" only after staging completed.
        if any(op["kind"] == "publish" for op in self.ops):
            write_atomic(self.area / "ready", b"")
        fsync_dir(self.area)

    @contextmanager
    def transaction(self) -> Iterator[None]:
        """The file system can be rolled back until this transaction succeeds."""
        if not self.prepared:
            raise RuntimeError("Missing file recovery record")
        with self.db.transaction() as conn:
            yield
            conn.execute("UPDATE material_changes SET committed=1 WHERE library_id=? AND id=?",
                         (self.library.library_id, self.key))

    @contextmanager
    def protect(self) -> Iterator[None]:
        try:
            yield
        except sqlite3.OperationalError as exc:
            raise LibraryUnavailable("SKAZ could not save the change. Check disk space and retry.") from exc
        finally:
            if self.prepared:
                self.recover()

    def recover(self) -> None:
        params = (self.library.library_id, self.key)
        with self.db.read() as conn:
            row = conn.execute("SELECT payload,committed FROM material_changes WHERE library_id=? "
                               "AND id=?", params).fetchone()
        if row is None:
            return
        self._path(self.library.relative(self.area))
        if not row["committed"]:
            payload = json.loads(row["payload"])
            if payload["version"] != 1:
                raise LibraryUnavailable("A newer SKAZ version is needed to recover this library.")
            self._undo(payload["ops"])
        try:
            if self.area.exists():
                shutil.rmtree(self.area)
                fsync_dir(self.area.parent)
            with self.db.write() as conn:
                conn.execute("DELETE FROM material_changes WHERE library_id=? AND id=?", params)
        except (OSError, sqlite3.Error):
            _LOG.warning("File operation cleanup deferred until the next scan")

    def _undo(self, ops: list[dict[str, str]]) -> None:
        if ops and ops[0]["kind"] == "move":
            src, dst = self._path(ops[0]["path"]), self._path(ops[0]["other"])
            # A failed exclusive rename never touched the competing destination.
            if src.exists() and (not dst.exists() or not src.samefile(dst)):
                return
        pending: OSError | LibraryUnavailable | None = None
        for op in reversed(ops):
            try:
                self._undo_one(op)
            except (LibraryUnavailable, OSError) as exc:
                # E.g. one wiki file has gone offline. Still restore the other
                # files before asking the user to resolve that conflict.
                pending = exc
                if ops[0]["kind"] == "move":
                    break
        if pending is not None:
            raise LibraryUnavailable(
                "A library change still needs recovery. Restore access to the affected files and rescan."
            ) from pending

    def _undo_one(self, op: dict[str, str]) -> None:
        path, other = self._path(op["path"]), self._path(op["other"])
        if op["kind"] == "publish":
            # A failed exclusive rename leaves the staged file and the competing page in place.
            if ((self.area / "ready").is_file() and not other.exists()
                    and path.is_file() and _digest(path.read_bytes()) == op["new"]):
                rename_exclusive(path, other)
                fsync_dir(path.parent)
        elif op["kind"] == "rewrite":
            if not path.is_file():
                raise LibraryUnavailable("A file needed for library recovery is unavailable.")
            current = _digest(path.read_bytes())
            if current != op["new"] or current == op["old"]:
                # Already original, or the failed compare-and-swap left
                # somebody else's edit in place.
                return
            content = other.read_bytes()
            if _digest(content) != op["old"]:
                raise LibraryUnavailable("The recovery copy has changed. The files were preserved.")
            write_atomic(path, content)
        else:
            if op["kind"] == "move" and op["old"]:
                _restore_name(other / op["old"], other / op["new"])
            _restore_name(path, other)


def recover_changes(library: Library, db: KnowledgeDatabase) -> None:
    with db.read() as conn:
        rows = conn.execute("SELECT id FROM material_changes WHERE library_id=?",
                            (library.library_id,)).fetchall()
    for row in rows:
        FileChange(library, db, row["id"]).recover()
