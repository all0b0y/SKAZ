"""Chats in ``knowledge.sqlite3`` (service data; see ``store/schema/chats.py``)."""
from __future__ import annotations

import json
import logging
import sqlite3
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import replace
from typing import Any, cast

from ..agents.engine import EngineId
from ..ids import utc_now_ms
from ..index.search import fts_query
from ..logsafe import error_note
from ..permissions.search_rules import ChatRules
from ..store.database import KnowledgeDatabase
from .followups import Followups
from .model import (
    Chat,
    Failure,
    Message,
    MessageInput,
    MessageState,
    Role,
    is_effort_note,
    part_to_json,
    parts_from_json,
)
from .text import plain_text

log = logging.getLogger(__name__)

_CHAT_COLUMNS = frozenset({
    "title", "title_auto", "pinned", "engine", "model", "effort", "folder_ids", "unread", "last_preview",
    "updated_at",
})
RESTART_REASON = "SKAZ was closed before the answer finished."
#: Bug 1 (2026-10-26): tests and decks opened from the wiki live beside the chat only. Their blocks
#: belong to this one SKAZ-owned thread, which is never listed, counted or found as a chat.
WIKI_STUDY_CHAT_ID = "chat-wiki-study"
HISTORY_SCAN = 32


#: 0.4.0 B3: a research task's chat says so (``KbChatSummary.research_task_id``).
_CHAT_SELECT = ("chat_threads.*, EXISTS(SELECT 1 FROM chat_personal_profiles p"
                " WHERE p.chat_id=chat_threads.id AND p.engine=chat_threads.engine) AS uses_profile,"
                " EXISTS(SELECT 1 FROM mcp_client_chats c WHERE c.chat_id=chat_threads.id)"
                " AS client_managed, (SELECT research_tasks.id FROM research_tasks"
                 " WHERE research_tasks.chat_id = chat_threads.id) AS research_task_id")


def _chat(row: sqlite3.Row) -> Chat:
    return Chat(
        id=row["id"], title=row["title"], title_auto=bool(row["title_auto"]), pinned=bool(row["pinned"]),
        engine=cast(EngineId, row["engine"]), model=row["model"], effort=row["effort"],
        recording_material_id=row["recording_material_id"], folder_ids=tuple(json.loads(row["folder_ids"])),
        unread=bool(row["unread"]), last_preview=row["last_preview"], created_at=row["created_at"],
        updated_at=row["updated_at"],
        research_task_id=row["research_task_id"], client_managed=bool(row["client_managed"]),
        profile_mode="personal" if row["uses_profile"] else "skaz",
    )


def _message(row: sqlite3.Row) -> Message:
    return Message(
        id=row["id"], chat_id=row["chat_id"], seq=int(row["seq"]), role=cast(Role, row["role"]),
        state=cast(MessageState, row["state"]), created_at=row["created_at"],
        parts=tuple(parts_from_json(json.loads(row["parts"]))),
        engine=cast(EngineId | None, row["engine"]), model=row["model"], effort=row["effort"],
        failure=Failure.from_json(json.loads(row["failure"])) if row["failure"] else None,
        input=MessageInput.from_json(json.loads(row["input"])) if row["input"] else None,
        reply_to=row["reply_to"], saved_page_id=row["saved_page_id"],
        work_duration_ms=row["work_duration_ms"],
    )


def _dump(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def searchable_text(message: Message) -> str:
    text = message.input.text if message.input is not None else ""
    return (text + "\n" + plain_text(message.parts)).strip()


class ChatRepository:
    def __init__(self, db: KnowledgeDatabase) -> None:
        self.db = db

    # -- chats ----------------------------------------------------------------

    def create(self, chat: Chat, *, search_rules: ChatRules | None = None,
               client_binding: tuple[str, str] | None = None) -> None:
        with self.db.write() as connection:
            connection.execute(
                "INSERT INTO chat_threads(id, title, title_auto, pinned, engine, model, effort, "
                "recording_material_id, folder_ids, unread, last_preview, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (chat.id, chat.title, int(chat.title_auto), int(chat.pinned), chat.engine, chat.model,
                 chat.effort, chat.recording_material_id, _dump(list(chat.folder_ids)), int(chat.unread),
                 chat.last_preview, chat.created_at, chat.updated_at),
            )
            self._index_title(connection, chat.id, chat.title)
            if chat.profile_mode == "personal":
                connection.execute("INSERT INTO chat_personal_profiles VALUES (?,?)", (chat.id, chat.engine))
            if client_binding is not None:
                client_id, library_id = client_binding
                bound = connection.execute(
                    "INSERT INTO mcp_client_chats SELECT ?, id, library_id FROM mcp_client_grants "
                    "WHERE id=? AND library_id=? AND chat_control=1", (chat.id, client_id, library_id),
                )
                if bound.rowcount != 1:
                    raise ValueError("The client no longer has chat access.")
            if search_rules is not None and not search_rules.is_default:
                data = search_rules.to_json()
                if search_rules.sources_only or search_rules.sources or search_rules.excluded:
                    data["sources_since"] = utc_now_ms()
                connection.execute(
                    "INSERT INTO chat_search_rules(chat_id, rules, updated_at) VALUES (?, ?, ?)",
                    (chat.id, _dump(data), chat.created_at))

    def set_profile(self, chat: Chat, personal: bool) -> bool:
        """Compare and change the binding, model and session in one transaction. Never touch the CLI."""
        with self.db.write() as connection:
            row = connection.execute(f"SELECT {_CHAT_SELECT} FROM chat_threads WHERE id=?",
                                     (chat.id,)).fetchone()
            if row is None or row['client_managed'] or row['engine'] != chat.engine:
                return False
            if bool(row['uses_profile']) == personal:
                return True
            if personal:
                connection.execute("INSERT INTO chat_personal_profiles VALUES (?,?)", (chat.id, chat.engine))
            else:
                connection.execute("DELETE FROM chat_personal_profiles WHERE chat_id=?", (chat.id,))
            connection.execute("DELETE FROM agent_sessions WHERE chat_id=?", (chat.id,))
            connection.execute("UPDATE chat_threads SET model=NULL, effort=NULL WHERE id=?", (chat.id,))
            return True

    def get(self, chat_id: str) -> Chat | None:
        with self.db.read() as connection:
            row = connection.execute(f"SELECT {_CHAT_SELECT} FROM chat_threads WHERE id = ?",
                                     (chat_id,)).fetchone()
        return _chat(row) if row else None

    def list_all(self, *, pinned_only: bool = False, recording_only: bool = False,
                 folder_id: str | None = None, ids: Iterable[str] | None = None,
                 limit: int | None = None, query: str | None = None, paged: bool = False,
                 after_key: str | None = None, after_id: str | None = None) -> list[Chat]:
        clauses: list[str] = ["id != ?"]
        args: list[Any] = [WIKI_STUDY_CHAT_ID]
        if pinned_only:
            clauses.append("pinned = 1")
        if query and query.strip():
            expression = fts_query(query)
            if expression is None:
                return []
            clauses.append('id IN (SELECT chat_id FROM chat_fts WHERE chat_fts MATCH ?)')
            args.append(expression)
        if after_id is not None:
            clauses.append('(updated_at,id) < (?,?)')
            args.extend((after_key, after_id))
        if recording_only:
            clauses.append("recording_material_id IS NOT NULL")
        if folder_id is not None:
            clauses.append("EXISTS (SELECT 1 FROM json_each(chat_threads.folder_ids) WHERE value = ?)")
            args.append(folder_id)
        if ids is not None:
            wanted = list(ids)
            if not wanted:
                return []
            clauses.append(f"id IN ({','.join('?' * len(wanted))})")
            args.extend(wanted)
        where = f" WHERE {' AND '.join(clauses)}"
        tie = 'id' if paged else 'rowid'
        sql = f"SELECT {_CHAT_SELECT} FROM chat_threads{where} ORDER BY updated_at DESC, {tie} DESC"
        if limit is not None:
            sql += " LIMIT ?"
            args.append(limit)
        with self.db.read() as connection:
            return [_chat(row) for row in connection.execute(sql, args).fetchall()]

    def count(self) -> int:
        with self.db.read() as connection:
            return int(connection.execute("SELECT COUNT(*) FROM chat_threads WHERE id != ?",
                                          (WIKI_STUDY_CHAT_ID,)).fetchone()[0])

    def search(self, query: str) -> set[str]:
        """Chats whose title or messages contain every word of ``query`` (prefix match)."""
        expression = fts_query(query)
        if expression is None:
            return set()
        with self.db.read() as connection:
            try:
                rows = connection.execute("SELECT DISTINCT chat_id FROM chat_fts WHERE chat_fts MATCH ?",
                                          (expression,)).fetchall()
            except sqlite3.OperationalError as error:
                log.warning("Chat search failed: %s", error_note(error))
                return set()
        return {row[0] for row in rows} - {WIKI_STUDY_CHAT_ID}

    def update(self, chat_id: str, **values: Any) -> None:
        if not values:
            return
        with self.db.write() as connection:
            self._set_chat(connection, chat_id, values)

    # One random receipt per profile, with no event, chat ID or personalization payload.
    # The Me writer lock resolves any previous pending operation before staging the next.
    def source_change_committed(self, receipt: str) -> bool:
        with self.db.read() as connection:
            return connection.execute(
                "SELECT 1 FROM settings WHERE key = 'chat.last_transaction' AND value = ?",
                (json.dumps(receipt),),
            ).fetchone() is not None

    @staticmethod
    def _record_change(connection: sqlite3.Connection, receipt: str | None) -> None:
        if receipt is not None:
            connection.execute(
                "INSERT INTO settings(key, value) VALUES ('chat.last_transaction', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value", (json.dumps(receipt),),
            )

    def delete(self, chat_id: str, receipt: str | None = None) -> bool:
        with self.db.write() as connection:
            connection.execute("DELETE FROM chat_fts WHERE chat_id = ?", (chat_id,))
            deleted = connection.execute("DELETE FROM chat_threads WHERE id = ?", (chat_id,)).rowcount > 0
            if deleted:
                self._record_change(connection, receipt)
            return deleted

    @classmethod
    def _set_chat(cls, connection: sqlite3.Connection, chat_id: str, values: Mapping[str, Any]) -> None:
        unknown = set(values) - _CHAT_COLUMNS
        if unknown:
            raise ValueError(f"Unknown chat columns: {sorted(unknown)}")
        if not values:
            return
        encoded = {key: (_dump(list(value)) if key == "folder_ids" else
                         int(value) if isinstance(value, bool) else value) for key, value in values.items()}
        assignments = ", ".join(f"{key} = ?" for key in encoded)
        connection.execute(f"UPDATE chat_threads SET {assignments} WHERE id = ?",
                           (*encoded.values(), chat_id))
        if "title" in values:
            cls._index_title(connection, chat_id, str(values["title"]))

    @staticmethod
    def _index_title(connection: sqlite3.Connection, chat_id: str, title: str) -> None:
        connection.execute("DELETE FROM chat_fts WHERE chat_id = ? AND message_id = ''", (chat_id,))
        connection.execute("INSERT INTO chat_fts(text, chat_id, message_id) VALUES (?, ?, '')",
                           (title, chat_id))

    # -- messages ---------------------------------------------------------------

    def add_messages(self, messages: Sequence[Message], chat_update: Mapping[str, Any], *,
                     sent_followup: str | None = None) -> list[Message]:
        """Insert messages (numbered after the chat's last one) and update their chat, in one transaction."""
        if not messages:
            return []
        chat_id = messages[0].chat_id
        added: list[Message] = []
        with self.db.write() as connection:
            last = int(connection.execute("SELECT COALESCE(MAX(seq), 0) FROM chat_messages WHERE chat_id = ?",
                                          (chat_id,)).fetchone()[0])
            for offset, given in enumerate(messages, start=1):
                message = replace(given, seq=last + offset)
                added.append(message)
                self._insert(connection, message)
            self._set_chat(connection, chat_id, chat_update)
            if sent_followup is not None:
                Followups.mark_sent(connection, chat_id, sent_followup, messages[0].id)
        return added

    def rewrite_from(self, question: Message, answer: Message,
                     chat_update: Mapping[str, Any], receipt: str | None = None) -> tuple[list[str], Message]:
        """An edited question (2026-10-21): every later message goes, its new input is stored and its
        new answer follows it — one transaction. Returns the removed ids and the answer as stored."""
        with self.db.write() as connection:
            removed = [row[0] for row in connection.execute(
                "SELECT id FROM chat_messages WHERE chat_id = ? AND seq > ? ORDER BY seq",
                (question.chat_id, question.seq)).fetchall()]
            connection.execute("DELETE FROM chat_messages WHERE chat_id = ? AND seq > ?",
                               (question.chat_id, question.seq))
            connection.executemany("DELETE FROM chat_fts WHERE message_id = ?", [(id_,) for id_ in removed])
            connection.execute(
                "UPDATE chat_messages SET parts = ?, input = ? WHERE id = ?",
                (_dump([part_to_json(part) for part in question.parts]),
                 _dump(question.input.to_json()) if question.input else None, question.id),
            )
            self._index_message(connection, question)
            stored = replace(answer, seq=question.seq + 1)
            self._insert(connection, stored)
            self._set_chat(connection, question.chat_id, chat_update)
            self._record_change(connection, receipt)
        return removed, stored

    def replace_answer(self, old: Message, answer: Message, chat_update: Mapping[str, Any]) -> Message:
        """Resume (2026-10-21): the interrupted answer gives its place to the new one — one transaction."""
        with self.db.write() as connection:
            connection.execute("DELETE FROM chat_messages WHERE id = ?", (old.id,))
            connection.execute("DELETE FROM chat_fts WHERE message_id = ?", (old.id,))
            stored = replace(answer, seq=old.seq)
            self._insert(connection, stored)
            self._set_chat(connection, old.chat_id, chat_update)
        return stored

    @classmethod
    def _insert(cls, connection: sqlite3.Connection, message: Message) -> None:
        connection.execute(
            "INSERT INTO chat_messages(id, chat_id, seq, role, state, engine, model, effort, parts, "
            "failure, input, reply_to, saved_page_id, created_at, work_duration_ms) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (message.id, message.chat_id, message.seq, message.role, message.state, message.engine,
             message.model, message.effort, _dump([part_to_json(part) for part in message.parts]),
             _dump(message.failure.to_json()) if message.failure else None,
             _dump(message.input.to_json()) if message.input else None, message.reply_to,
             message.saved_page_id, message.created_at, message.work_duration_ms),
        )
        cls._index_message(connection, message)

    def save_message(self, message: Message, chat_update: Mapping[str, Any] | None = None) -> None:
        """Write the current checkpoint or terminal state, including the measured work duration."""
        with self.db.write() as connection:
            connection.execute(
                "UPDATE chat_messages SET state = ?, parts = ?, failure = ?, saved_page_id = ?, "
                "work_duration_ms = ? WHERE id = ?",
                (message.state, _dump([part_to_json(part) for part in message.parts]),
                 _dump(message.failure.to_json()) if message.failure else None, message.saved_page_id,
                 message.work_duration_ms, message.id),
            )
            self._index_message(connection, message)
            self._set_chat(connection, message.chat_id, chat_update or {})

    def messages(self, chat_id: str) -> list[Message]:
        with self.db.read() as connection:
            rows = connection.execute("SELECT * FROM chat_messages WHERE chat_id = ? ORDER BY seq",
                                      (chat_id,)).fetchall()
        return [message for message in map(_message, rows) if not is_effort_note(message)]

    def message(self, chat_id: str, message_id: str) -> Message | None:
        with self.db.read() as connection:
            row = connection.execute("SELECT * FROM chat_messages WHERE chat_id = ? AND id = ?",
                                     (chat_id, message_id)).fetchone()
        return _message(row) if row else None

    def authored_history(self, chat_id: str, before: int, message_id: str | None,
                         ) -> list[tuple[str, int, str | None]]:
        """Only original text, not attachments/quotes/replies, in a bounded page of this chat."""
        base = ("SELECT m.id,m.seq,json_extract(m.input, '$.text') AS original FROM chat_messages m "
                "WHERE m.chat_id=? AND m.seq<? AND m.role='user' "
                "AND NOT EXISTS(SELECT 1 FROM mcp_client_chats c WHERE c.chat_id=m.chat_id)")
        with self.db.read() as connection:
            if message_id is not None:
                rows = connection.execute(base + " AND m.id=?", (chat_id, before, message_id)).fetchall()
            else:
                rows = connection.execute(base + " ORDER BY m.seq DESC LIMIT ?",
                                          (chat_id, before, HISTORY_SCAN + 1)).fetchall()
        return [(row['id'], row['seq'], row['original']) for row in rows]

    def interrupt_streaming(self) -> int:
        """At startup: answers that were streaming when SKAZ stopped become "interrupted" (resumable)."""
        failure = _dump(Failure("other", RESTART_REASON).to_json())
        with self.db.write() as connection:
            return connection.execute(
                "UPDATE chat_messages SET state = 'interrupted', failure = ? WHERE state = 'streaming'",
                (failure,),
            ).rowcount

    @staticmethod
    def _index_message(connection: sqlite3.Connection, message: Message) -> None:
        connection.execute("DELETE FROM chat_fts WHERE message_id = ?", (message.id,))
        if message.role == "system":
            return
        text = searchable_text(message)
        if text:
            connection.execute("INSERT INTO chat_fts(text, chat_id, message_id) VALUES (?, ?, ?)",
                               (text, message.chat_id, message.id))
