"""Keep every question and its answer in SKAZ's own database, to be found again from another chat."""
from __future__ import annotations

import sqlite3
from collections.abc import Sequence
from dataclasses import dataclass

#: Settings → Me → Search earlier chats. On unless the user turned it off.
SETTING = "chat_history_search"
#: The latest question of a chat may still be running. After this long without an answer there is none.
WAIT_FOR_ANSWER = "-1 day"


@dataclass(frozen=True)
class OpenChat:
    chat_id: str
    request_ids: tuple[str, ...]
    #: From before SKAZ kept questions: they are to be read as well.
    whole: bool = False


def record_question(connection: sqlite3.Connection, chat_id: str, request_id: str, asked_at: str,
                    text: str, *, remember: bool = True) -> None:
    """``remember``: whether the memory may read it later. Asked while the memory is off, it never does."""
    added = connection.execute(
        "INSERT OR IGNORE INTO chat_exchanges(chat_id, request_id, asked_at, question) VALUES (?, ?, ?, ?)",
        (chat_id, request_id, asked_at, text.strip()))
    if added.rowcount and not remember:
        connection.execute("INSERT INTO memory_read(exchange_id) VALUES (?)", (added.lastrowid,))


def answer_missing(connection: sqlite3.Connection, chat_id: str, request_id: str) -> bool:
    return connection.execute(
        "SELECT 1 FROM chat_exchanges WHERE chat_id = ? AND request_id = ? AND coalesce(answer, '') = ''",
        (chat_id, request_id)).fetchone() is not None


def record_answer(connection: sqlite3.Connection, chat_id: str, request_id: str, text: str) -> None:
    """The first finished answer stays. A deleted chat has no row left to write to."""
    connection.execute(
        "UPDATE chat_exchanges SET answer = ? "
        "WHERE chat_id = ? AND request_id = ? AND coalesce(answer, '') = ''",
        (text.strip(), chat_id, request_id))


def chats_without_answers(connection: sqlite3.Connection, library_id: str, limit: int) -> Sequence[OpenChat]:
    """Chats whose answers BB has and SKAZ does not: older than this copy, or finished out of sight."""
    rows = connection.execute(
        "WITH missing AS (SELECT chat_id, group_concat(request_id, char(10)) AS ids FROM ("
        "  SELECT chat_id, request_id FROM chat_exchanges WHERE answer IS NULL ORDER BY id) "
        "GROUP BY chat_id) "
        "SELECT b.chat_id, coalesce(m.ids, '') AS ids, u.chat_id IS NOT NULL AS whole "
        "FROM bb_chat_bindings b JOIN chat_threads t ON t.id = b.chat_id "
        "LEFT JOIN missing m ON m.chat_id = b.chat_id "
        "LEFT JOIN chat_history_unread u ON u.chat_id = b.chat_id "
        "WHERE b.library_id = ? AND b.archived_at_ms IS NULL "
        "AND (m.ids IS NOT NULL OR u.chat_id IS NOT NULL) "
        "ORDER BY t.updated_at DESC LIMIT ?", (library_id, limit)).fetchall()
    return [OpenChat(row["chat_id"], tuple(row["ids"].split("\n")) if row["ids"] else (), bool(row["whole"]))
            for row in rows]


def close_unanswered(connection: sqlite3.Connection, chat_id: str) -> None:
    """After the whole chat was read: a question still without an answer was stopped or failed."""
    connection.execute(
        "UPDATE chat_exchanges SET answer = '' WHERE chat_id = ? AND answer IS NULL AND ("
        "  (datetime(asked_at), id) < (SELECT datetime(asked_at), id FROM chat_exchanges WHERE chat_id = ? "
        "                              ORDER BY datetime(asked_at) DESC, id DESC LIMIT 1) "
        "  OR datetime(asked_at) < datetime('now', ?))", (chat_id, chat_id, WAIT_FOR_ANSWER))


def mark_read(connection: sqlite3.Connection, chat_id: str) -> None:
    connection.execute("DELETE FROM chat_history_unread WHERE chat_id = ?", (chat_id,))
