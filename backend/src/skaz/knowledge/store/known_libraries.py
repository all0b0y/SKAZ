"""Which libraries were opened here, and whether each is still in its folder."""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from pathlib import Path

from ..ids import utc_now
from ..library.layout import read_marker
from .database import KnowledgeDatabase


@dataclass(frozen=True)
class KnownLibrary:
    library_id: str
    root: str
    opened_at: str
    current: bool

    @property
    def available(self) -> bool:
        """This very library is in its folder now: not another one, not a disk that is unplugged."""
        try:
            marker = read_marker(Path(self.root))
        except OSError:
            return False
        return marker is not None and marker.library_id == self.library_id


def opened(connection: sqlite3.Connection, library_id: str, root: str) -> None:
    """The library is known by its id: found in another folder, it is the same one."""
    connection.execute(
        "INSERT INTO known_libraries(library_id, root, opened_at) VALUES (?, ?, ?)"
        " ON CONFLICT(library_id) DO UPDATE SET root = excluded.root, opened_at = excluded.opened_at",
        (library_id, root, utc_now()))


def listed(db: KnowledgeDatabase) -> list[KnownLibrary]:
    """The open one first, then the last opened."""
    with db.read() as connection:
        rows = connection.execute(
            "SELECT k.library_id, k.root, k.opened_at, s.library_id IS NOT NULL AS current"
            " FROM known_libraries k LEFT JOIN library_state s ON s.library_id = k.library_id"
            " ORDER BY current DESC, k.opened_at DESC, k.rowid DESC").fetchall()
    return [KnownLibrary(row["library_id"], row["root"], row["opened_at"], bool(row["current"]))
            for row in rows]
