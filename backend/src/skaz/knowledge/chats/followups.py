"""The chat owns its queue, not the visible tab. Only a normal answer drains it."""
from __future__ import annotations

import sqlite3
from collections.abc import Sequence
from typing import Any, Literal

from ..errors import LibraryConflict, NotFound
from ..ids import new_id
from ..keyed_locks import KeyedLocks
from ..store.database import KnowledgeDatabase

Kind = Literal["clarify", "next"]


class Followups:
    def __init__(self, db: KnowledgeDatabase) -> None:
        self.db = db
        self.locks = KeyedLocks()
        with db.write() as con:
            con.execute("UPDATE chat_followups SET state=CASE WHEN EXISTS ("
                        "SELECT 1 FROM chat_messages WHERE id=chat_followups.message_id "
                        "AND chat_id=chat_followups.chat_id AND role='user') THEN "
                        "CASE kind WHEN 'next' THEN 'sent' ELSE 'delivered' END "
                        "WHEN state='delivering' THEN 'unknown' WHEN kind='next' THEN 'held' "
                        "ELSE 'undelivered' END WHERE state IN ('sending','delivering','queued','waiting')")

    def list(self, chat: str) -> list[dict[str, Any]]:
        with self.db.read() as con:
            rows = con.execute("SELECT id,answer_id,kind,text,state FROM chat_followups WHERE chat_id=? "
                               "AND state NOT IN ('sent','delivered','removed') ORDER BY seq", (chat,))
            recent = con.execute("SELECT id,answer_id,kind,text,state FROM chat_followups WHERE chat_id=? "
                                 "AND state IN ('sent','delivered') ORDER BY seq DESC LIMIT 10", (chat,))
            return [dict(row) for row in [*reversed(recent.fetchall()), *rows]]

    def get(self, chat: str, ident: str) -> dict[str, Any] | None:
        with self.db.read() as con:
            row = con.execute("SELECT * FROM chat_followups WHERE chat_id=? AND id=?",
                              (chat, ident)).fetchone()
        return dict(row) if row is not None else None

    def require(self, chat: str, ident: str) -> dict[str, Any]:
        row = self.get(chat, ident)
        if row is None:
            raise NotFound("This follow-up is no longer available.")
        return row

    def add(self, chat: str, ident: str, answer: str, kind: Kind, text: str) -> dict[str, Any]:
        with self.db.write() as con:
            count, = con.execute("SELECT count(*) FROM chat_followups WHERE chat_id=? AND state NOT IN "
                                 "('sent','delivered','removed')", (chat,)).fetchone()
            if count >= 32:
                raise LibraryConflict("Remove an old follow-up before adding another.")
            con.execute("INSERT INTO chat_followups(chat_id,id,answer_id,kind,text,state,message_id) "
                        "VALUES (?,?,?,?,?,?,?)", (chat, ident, answer, kind, text,
                                                   'queued' if kind == 'next' else 'waiting', new_id('msg')))
        return self.require(chat, ident)

    def state(self, chat: str, ident: str, state: str) -> dict[str, Any]:
        with self.db.write() as con:
            con.execute("UPDATE chat_followups SET state=? WHERE chat_id=? AND id=?", (state, chat, ident))
        return self.require(chat, ident)

    @staticmethod
    def mark_sent(con: sqlite3.Connection, chat: str, ident: str, user: str) -> None:
        """Use the same transaction that inserts the queued user message and its answer."""
        updated = con.execute("UPDATE chat_followups SET state='sent' WHERE chat_id=? AND id=? "
                              "AND message_id=? AND kind='next' AND state='sending'", (chat, ident, user))
        if updated.rowcount != 1:
            raise LibraryConflict("This follow-up is no longer being sent.")

    def hold_uncommitted_send(self, chat: str, ident: str) -> dict[str, Any]:
        """Admission failed; never overwrite a committed receipt, even if its readback failed."""
        with self.db.write() as con:
            con.execute("UPDATE chat_followups SET state='held' WHERE chat_id=? AND id=? AND state='sending'",
                        (chat, ident))
        return self.require(chat, ident)

    def waiting(self, chat: str, answer: str) -> Sequence[dict[str, Any]]:
        with self.db.read() as con:
            return [dict(row) for row in con.execute("SELECT * FROM chat_followups WHERE chat_id=? "
                    "AND answer_id=? AND state='waiting' ORDER BY seq", (chat, answer))]

    def finish(self, chat: str, answer: str, normal: bool) -> str | None:
        with self.db.write() as con:
            con.execute("UPDATE chat_followups SET state='undelivered' WHERE chat_id=? AND answer_id=? "
                        "AND state='waiting'", (chat, answer))
            if not normal:
                con.execute("UPDATE chat_followups SET state='held' WHERE chat_id=? AND state='queued'",
                            (chat,))
                return None
            row = con.execute("SELECT id FROM chat_followups WHERE chat_id=? AND state='queued' "
                              "ORDER BY seq LIMIT 1", (chat,)).fetchone()
            return str(row[0]) if row else None
