"""Chats in ``knowledge.sqlite3`` (service data; see ``store/schema/chats.py``)."""
from __future__ import annotations

import json
import logging
import sqlite3
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import replace
from typing import Any, cast

from ..agents.engine import EngineId
from ..errors import NotFound
from ..ids import new_id, utc_now_ms
from ..index.search import fts_query
from ..logsafe import error_note
from ..permissions.search_rules import ChatRules
from ..store.database import KnowledgeDatabase
from ..store.schema.chats import WIKI_STUDY_CHAT_ID as WIKI_STUDY_CHAT_ID
from .branch import copy_messages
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
from .text import plain_text, preview, utc_now

log = logging.getLogger(__name__)

_CHAT_COLUMNS = frozenset({
    "title", "title_auto", "pinned", "engine", "model", "effort", "folder_ids", "unread", "last_preview",
    "updated_at",
})
RESTART_REASON = "SKAZ was closed before the answer finished."


#: 0.4.0 B3: a research task's chat says so (``KbChatSummary.research_task_id``).
_ARCHIVED = "EXISTS (SELECT 1 FROM chat_archive WHERE chat_id = chat_threads.id)"
_CHAT_SELECT = (f"chat_threads.*, {_ARCHIVED} AS archived, (SELECT research_tasks.id FROM research_tasks"
                 " WHERE research_tasks.chat_id = chat_threads.id) AS research_task_id")

_LEGACY_CHAT = (
    "NOT EXISTS (SELECT 1 FROM bb_chat_bindings b WHERE b.chat_id = chat_threads.id) "
    "AND NOT EXISTS (SELECT 1 FROM bb_chat_adoptions a WHERE a.chat_id = chat_threads.id)"
)


def _chat(row: sqlite3.Row) -> Chat:
    return Chat(
        id=row["id"], title=row["title"], title_auto=bool(row["title_auto"]), pinned=bool(row["pinned"]),
        engine=cast(EngineId, row["engine"]), model=row["model"], effort=row["effort"],
        recording_material_id=row["recording_material_id"], folder_ids=tuple(json.loads(row["folder_ids"])),
        unread=bool(row["unread"]), last_preview=row["last_preview"], created_at=row["created_at"],
        updated_at=row["updated_at"], archived=bool(row["archived"]),
        research_task_id=row["research_task_id"] if "research_task_id" in row.keys() else None  # noqa: SIM118,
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

    def create(self, chat: Chat, *, search_rules: ChatRules | None = None) -> None:
        with self.db.write() as connection:
            self.insert(connection, chat, search_rules=search_rules)

    @classmethod
    def insert(cls, connection: sqlite3.Connection, chat: Chat,
               *, search_rules: ChatRules | None = None) -> None:
        """Insert a chat in an existing transaction, including its title index and optional rules."""
        connection.execute(
            "INSERT INTO chat_threads(id, title, title_auto, pinned, engine, model, effort, "
            "recording_material_id, folder_ids, unread, last_preview, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (chat.id, chat.title, int(chat.title_auto), int(chat.pinned), chat.engine, chat.model,
             chat.effort, chat.recording_material_id, _dump(list(chat.folder_ids)), int(chat.unread),
             chat.last_preview, chat.created_at, chat.updated_at),
        )
        cls._index_title(connection, chat.id, chat.title)
        if search_rules is not None and not search_rules.is_default:
            if search_rules.web_mode == "allow":
                connection.execute("INSERT INTO web_search_grants(chat_id, granted_at) VALUES (?, ?)",
                                   (chat.id, chat.created_at))
                search_rules = replace(search_rules, web_mode="ask")
            data = search_rules.to_json()
            if search_rules.library_sources != ChatRules().library_sources:
                data["sources_since"] = utc_now_ms()
            connection.execute(
                "INSERT INTO chat_search_rules(chat_id, rules, updated_at) VALUES (?, ?, ?)",
                (chat.id, _dump(data), chat.created_at))


    def get(self, chat_id: str) -> Chat | None:
        with self.db.read() as connection:
            row = connection.execute(f"SELECT {_CHAT_SELECT} FROM chat_threads WHERE id = ?",
                                     (chat_id,)).fetchone()
        return _chat(row) if row else None

    def legacy_snapshot(self, chat_id: str) -> tuple[Chat, list[Message]] | None:
        with self.db.read() as connection:
            row = connection.execute(
                f"SELECT {_CHAT_SELECT} FROM chat_threads WHERE id = ? AND id != ? AND {_LEGACY_CHAT}",
                (chat_id, WIKI_STUDY_CHAT_ID),
            ).fetchone()
            if row is None:
                return None
            messages = self.messages(chat_id)
        return _chat(row), messages

    def list_all(self, *, pinned_only: bool = False, recording_only: bool = False,
                 folder_id: str | None = None, ids: Iterable[str] | None = None,
                 limit: int | None = None, query: str | None = None, paged: bool = False,
                 after_key: str | None = None, after_id: str | None = None,
                 legacy_only: bool = False, archived: bool | None = None) -> list[Chat]:
        clauses: list[str] = ["id != ?"]
        args: list[Any] = [WIKI_STUDY_CHAT_ID]
        if archived is not None:
            clauses.append(_ARCHIVED if archived else f"NOT {_ARCHIVED}")
        if legacy_only:
            clauses.append(_LEGACY_CHAT)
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
            clauses.append("id IN (SELECT value FROM json_each(?))")
            args.append(json.dumps(wanted))
        where = f" WHERE {' AND '.join(clauses)}"
        tie = 'id' if paged else 'rowid'
        sql = f"SELECT {_CHAT_SELECT} FROM chat_threads{where} ORDER BY updated_at DESC, {tie} DESC"
        if limit is not None:
            sql += " LIMIT ?"
            args.append(limit)
        with self.db.read() as connection:
            return [_chat(row) for row in connection.execute(sql, args).fetchall()]

    def count(self, *, legacy_only: bool = False) -> int:
        sql = f"SELECT COUNT(*) FROM chat_threads WHERE id != ? AND NOT {_ARCHIVED}"
        if legacy_only:
            sql += f" AND {_LEGACY_CHAT}"
        with self.db.read() as connection:
            return int(connection.execute(sql, (WIKI_STUDY_CHAT_ID,)).fetchone()[0])

    def branch_parent(self, chat_id: str) -> tuple[str, str, int] | None:
        with self.db.read() as connection:
            row = connection.execute(
                "SELECT t.id, t.title, b.source_seq FROM chat_branches b "
                "JOIN chat_threads t ON t.id = b.source_id WHERE b.chat_id = ?", (chat_id,),
            ).fetchone()
        return (row[0], row[1], row[2]) if row else None

    def branch(self, chat_id: str, message_id: str) -> str:
        """Write the prefix, independent IDs, title index, search scope and parent link atomically."""
        with self.db.write() as connection:
            row = connection.execute(
                f"SELECT {_CHAT_SELECT} FROM chat_threads WHERE id = ? AND id != ? AND {_LEGACY_CHAT}",
                (chat_id, WIKI_STUDY_CHAT_ID),
            ).fetchone()
            if row is None:
                raise NotFound("Chat not found.")
            source = _chat(row)
            rows = connection.execute(
                "SELECT * FROM chat_messages WHERE chat_id = ? AND seq <= "
                "(SELECT seq FROM chat_messages WHERE chat_id = ? AND id = ?) ORDER BY seq",
                (chat_id, chat_id, message_id),
            )
            prefix = [message for message in map(_message, rows) if not is_effort_note(message)]
            if not prefix or prefix[-1].id != message_id:
                raise NotFound("Message not found.")
            branch_id = new_id("chat")
            copies = copy_messages(connection, branch_id, prefix)
            now = utc_now()
            branch = replace(
                source, id=branch_id, title=f"Branch of {source.title}"[:200], title_auto=False,
                unread=False, pinned=False, archived=False, research_task_id=None,
                created_at=now, updated_at=now, last_preview=preview(copies[-1].parts),
            )
            self.insert(connection, branch)
            for message in copies:
                self._insert(connection, message)
            connection.execute(
                "INSERT INTO chat_search_rules(chat_id, rules, updated_at) "
                "SELECT ?, json_set(rules, '$.everywhere_once', json('false')), ? "
                "FROM chat_search_rules WHERE chat_id = ?", (branch_id, now, chat_id),
            )
            connection.execute(
                "INSERT INTO chat_branches(chat_id, source_id, source_seq) VALUES (?, ?, ?)",
                (branch_id, chat_id, prefix[-1].seq),
            )
            return branch_id

    def set_archived(self, chat_id: str, archived: bool) -> None:
        with self.db.write() as connection:
            if archived:
                connection.execute(
                    "INSERT OR IGNORE INTO chat_archive(chat_id) SELECT id FROM chat_threads WHERE id = ?",
                    (chat_id,),
                )
            else:
                connection.execute("DELETE FROM chat_archive WHERE chat_id = ?", (chat_id,))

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
            connection.execute("DELETE FROM chat_context_parts WHERE chat_id = ?", (chat_id,))
            deleted = connection.execute("DELETE FROM chat_threads WHERE id = ?", (chat_id,)).rowcount > 0
            if deleted:
                self._record_change(connection, receipt)
            return deleted

    def context_parts(self, chat_id: str) -> list[dict[str, Any]]:
        """A chat without measurements is distinct from a missing chat."""
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT p.kind, p.characters FROM chat_threads AS t "
                "LEFT JOIN chat_context_parts AS p ON t.id = p.chat_id WHERE t.id = ? ORDER BY p.kind",
                (chat_id,),
            ).fetchall()
        if not rows:
            raise NotFound("Chat not found.")
        return [dict(row) for row in rows if row["kind"] is not None]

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

    def add_messages(self, messages: Sequence[Message], chat_update: Mapping[str, Any]) -> list[Message]:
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
