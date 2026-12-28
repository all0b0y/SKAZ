"""The writer and the scanner see the same decisions as the Wiki screen."""
from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterable

from ..markdown.text import match_key
from .database import KnowledgeDatabase


def suppressed(db: KnowledgeDatabase, material_id: str) -> set[str]:
    with db.read() as conn:
        return {row[0] for row in conn.execute(
            "SELECT name FROM wiki_suppressed WHERE material_id=? "
            "AND library_id=(SELECT library_id FROM library_state WHERE id=1)", (material_id,))}


def named_again(conn: sqlite3.Connection, names: Iterable[str | None]) -> None:
    """Even an external creation ends the decision, including the other names of that page.

    Only a title or an original name counts. A page that stayed often shares an alias with the deleted
    duplicate, and one that already had the name at the deletion is not a new page about it.
    """
    conn.execute(
        "DELETE FROM wiki_suppressed WHERE undo_id IN (SELECT undo_id FROM wiki_suppressed "
        "WHERE NOT shared AND library_id=(SELECT library_id FROM library_state WHERE id=1) "
        "AND name IN (SELECT value FROM json_each(?)))",
        (json.dumps([match_key(name) for name in names if name]),))


def returned(conn: sqlite3.Connection, page_id: str) -> None:
    """The page itself is back, by an undo in a chat or with its file. Nothing is left to bring back."""
    here = ("SELECT undo_id FROM wiki_deleted WHERE page_id=? AND merged_into IS NULL "
            "AND library_id=(SELECT library_id FROM library_state WHERE id=1)")
    conn.execute(f"DELETE FROM wiki_suppressed WHERE undo_id IN ({here})", (page_id,))
    conn.execute(f"DELETE FROM wiki_deleted WHERE undo_id IN ({here})", (page_id,))


def merged_names(connection: sqlite3.Connection, keys: list[str] | None = None) -> list[sqlite3.Row]:
    """Reader and graph agree on explicit names. A shared alias cannot choose a destination."""
    # Older indexes can also be opened with only the core and graph schemas.
    if not connection.execute("SELECT 1 FROM schema_versions WHERE name='wiki_choices'").fetchone():
        return []
    return connection.execute(
        "SELECT n.name,p.id,p.kind,p.title,p.rel_path FROM wiki_merged_names n "
        "JOIN pages p ON p.id=n.page_id WHERE n.library_id="
        "(SELECT library_id FROM library_state WHERE id=1) "
        "AND (? OR n.name IN (SELECT value FROM json_each(?))) GROUP BY n.name "
        "HAVING count(DISTINCT n.page_id)=1", (keys is None, json.dumps(keys))).fetchall()
