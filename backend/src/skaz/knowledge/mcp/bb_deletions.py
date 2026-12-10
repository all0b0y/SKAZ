"""Only an archived, exactly bound conversation can enter permanent deletion."""
from __future__ import annotations

from sqlite3 import Connection

from .bb_bindings import BbBindingConflict, BbChatBindings
from .bb_models import BbThread


def deleting(connection: Connection, chat_id: str) -> bool:
    query = "SELECT 1 FROM bb_chat_deletions WHERE chat_id = ?"
    return connection.execute(query, (chat_id,)).fetchone() is not None


def deletion_action(bindings: BbChatBindings, thread: BbThread, action: str) -> None:
    with bindings.kb.db.write() as connection:
        row = bindings.matching_row(connection, thread)
        if bindings.kb.view().library_id != row["library_id"]:
            raise BbBindingConflict("BB_LIBRARY_MISMATCH")
        if row["archived_at_ms"] is None:
            raise BbBindingConflict("BB_ARCHIVE_REQUIRED")
        if action == "prepare":
            connection.execute("INSERT OR IGNORE INTO bb_chat_deletions(chat_id) VALUES (?)",
                               (thread.chat_id,))
        elif not deleting(connection, thread.chat_id):
            raise BbBindingConflict("BB_DELETE_NOT_REQUESTED")
        elif action == "cancel":
            connection.execute("DELETE FROM bb_chat_deletions WHERE chat_id = ?", (thread.chat_id,))


def pending_deletions(bindings: BbChatBindings) -> list[BbThread]:
    library_id = bindings.kb.view().library_id
    with bindings.kb.db.read() as connection:
        rows = connection.execute(
            "SELECT b.chat_id, b.thread_id, b.project_id, b.host_id, b.provider_id FROM bb_chat_deletions d "
            "JOIN bb_chat_bindings b ON b.chat_id = d.chat_id "
            "WHERE b.library_id = ? AND b.archived_at_ms IS NOT NULL",
            (library_id,),
        ).fetchall()
    return [BbThread(**dict(row)) for row in rows]
