"""The libraries this profile has opened: id and last known folder.

One of them is open (``library_state``).
"""
from __future__ import annotations

NAME = "known_libraries"
VERSION = 1

#: A profile from before the list starts it with the library it has open.
SQL = """
CREATE TABLE IF NOT EXISTS known_libraries (
    library_id TEXT PRIMARY KEY,
    root       TEXT NOT NULL,
    opened_at  TEXT NOT NULL
);
INSERT OR IGNORE INTO known_libraries(library_id, root, opened_at)
    SELECT library_id, root, connected_at FROM library_state;
"""
