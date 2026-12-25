"""Rows of ``explore_calls``: what the agents of Explore did. The main agent's own are also its memory."""
from __future__ import annotations

import json
import sqlite3
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from ..api.schemas_calls import (
    KbCallAnswer,
    KbCallKind,
    KbCallSorted,
    KbCallState,
    KbExploreCall,
    KbTopicHandoff,
)
from ..errors import NotFound
from ..ids import new_id, utc_now_ms
from ..store.database import KnowledgeDatabase

#: These change something of the user's, and only at the user's request.
CHANGES: frozenset[KbCallKind] = frozenset({
    "search", "add", "pin", "unpin", "archive", "restore", "watch", "unwatch", "sort"})
MAX_SHOWN = 400
_ROWS = """
    SELECT c.*, coalesce(t.merged_into, t.id) AS live_topic,
           (SELECT title FROM explore_topics WHERE id = coalesce(t.merged_into, t.id)) AS title
    FROM explore_calls c LEFT JOIN explore_topics t ON t.id = c.topic_id
"""


@dataclass(frozen=True)
class Call:
    id: str
    chat_id: str
    request_id: str
    kind: KbCallKind
    state: KbCallState
    topic_id: str | None
    title: str
    details: dict[str, Any]
    created_at: str

    @property
    def text(self) -> str:
        return str(self.details.get("text") or "")

    @property
    def answer(self) -> KbCallAnswer | None:
        raw = self.details.get("answer")
        return KbCallAnswer.model_validate(raw) if raw else None

    @property
    def can_undo(self) -> bool:
        return self.state == "done" and self.kind in CHANGES and not self.details.get("lasting")

    @property
    def sorted(self) -> KbCallSorted | None:
        if self.kind != "sort":
            return None
        return KbCallSorted(to_keep=self.details["to_keep"], kept=len(self.details["added"]),
                            failed=self.details["failed"], removed=len(self.details["removed"]))

    def view(self) -> KbExploreCall:
        names = ("in_a_row", "go", "others", "run_id", "act", "new_topic", "paper", "material_id",
                 "every")
        return KbExploreCall(
            id=self.id, chat_id=self.chat_id, kind=self.kind, state=self.state, topic_id=self.topic_id,
            topic_title=self.title, text=self.text, created_at=self.created_at,  # type: ignore[arg-type]
            answer=self.answer, sorted=self.sorted, saved=bool(self.details.get("saved")),
            can_undo=self.can_undo,
            **{name: self.details[name] for name in names if name in self.details},
        )


def _call(row: sqlite3.Row) -> Call:
    details = json.loads(row["details_json"])
    return Call(row["id"], row["chat_id"], row["request_id"], row["kind"], row["state"], row["live_topic"],
                str(row["title"] or details.get("title") or ""), details, row["created_at"])


class CallStore:
    def __init__(self, db: KnowledgeDatabase) -> None:
        self.db = db

    def add(self, *, chat_id: str, request_id: str, kind: KbCallKind, topic_id: str | None = None,
            state: KbCallState = "done", **details: Any) -> Call:
        call_id = new_id("call")
        with self.db.write() as connection:
            connection.execute(
                "INSERT INTO explore_calls(id, chat_id, request_id, kind, state, topic_id, details_json,"
                " created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (call_id, chat_id, request_id, kind, state, topic_id,
                 json.dumps(details, ensure_ascii=False), utc_now_ms()))
        return self.get(call_id)

    def change(self, call_id: str, state: KbCallState | None = None, *, topic_id: str | None = None,
               **details: Any) -> Call:
        """What is not named stays as it was."""
        with self.db.write() as connection:
            connection.execute(
                "UPDATE explore_calls SET state = coalesce(?, state), topic_id = coalesce(?, topic_id),"
                " details_json = json_patch(details_json, ?) WHERE id = ?",
                (state, topic_id, json.dumps(details, ensure_ascii=False), call_id))
        return self.get(call_id)

    def _read(self, where: str, values: Sequence[Any], order: str = "c.rowid", limit: int = MAX_SHOWN
              ) -> list[Call]:
        with self.db.read() as connection:
            rows = connection.execute(f"{_ROWS} WHERE {where} ORDER BY {order} LIMIT ?",
                                      (*values, limit)).fetchall()
        return [_call(row) for row in rows]

    def get(self, call_id: str) -> Call:
        found = self._read("c.id = ?", (call_id,))
        if not found:
            raise NotFound("This step wasn't found.")
        return found[0]

    def of_chat(self, chat_id: str) -> list[Call]:
        return self._read("c.chat_id = ?", (chat_id,), "c.rowid DESC")[::-1]

    def of_message(self, chat_id: str, request_id: str) -> list[Call]:
        return self._read("c.chat_id = ? AND c.request_id = ?", (chat_id, request_id))

    def latest(self, limit: int) -> list[Call]:
        """The newest steps of the main agent whose topic is still there. A specialist's own are not."""
        return self._read(
            "c.state = 'done' AND t.id IS NOT NULL AND EXISTS (SELECT 1 FROM bb_chat_bindings b"
            " WHERE b.chat_id = c.chat_id AND json_extract(b.scope, '$.kind') = 'explore')", (),
            "c.rowid DESC", limit)

    def in_a_row(self, chat_id: str, topic_id: str) -> int:
        """Questions to one specialist without another topic or a move in between."""
        count = 0
        for call in self._read("c.chat_id = ? AND c.kind IN ('ask','open') AND c.state = 'done'", (chat_id,),
                               "c.rowid DESC", 20):
            if call.kind != "ask" or call.topic_id != topic_id:
                break
            count += 1
        return count

    # -- notes to a specialist -------------------------------------------------------------------------

    def is_note(self, chat_id: str, text: str) -> bool:
        with self.db.read() as connection:
            return from_agent(connection, chat_id, text)

    def handoffs(self, topic_id: str) -> list[KbTopicHandoff]:
        """Notes the specialist received or is about to receive. An offer that was not taken is none."""
        rows = self._read("c.kind = 'open' AND coalesce(t.merged_into, t.id) = ?"
                          " AND json_extract(c.details_json, '$.go') = 1", (topic_id,))
        return [KbTopicHandoff(id=row.id, texts=[*row.details.get("earlier", []), row.text],
                               waiting=not row.details.get("taken"),
                               created_at=row.created_at)  # type: ignore[arg-type]
                for row in rows if row.text]

    def take(self, call_id: str) -> str | None:
        """The note, for the first who asks. Two windows never send it twice."""
        with self.db.write() as connection:
            taken = connection.execute(
                "UPDATE explore_calls SET details_json = json_set(details_json, '$.taken', 1)"
                " WHERE id = ? AND kind = 'open' AND json_extract(details_json, '$.taken') IS NULL",
                (call_id,)).rowcount
        return self.get(call_id).text if taken else None

    def recover(self) -> None:
        """What was running when SKAZ stopped will not finish. Of sorted papers, those that were not added
        by then go on waiting."""
        with self.db.write() as connection:
            connection.execute("UPDATE explore_calls SET state = CASE kind WHEN 'sort' THEN 'done'"
                               " ELSE 'failed' END WHERE state = 'running'")


def from_agent(connection: sqlite3.Connection, chat_id: str, text: str) -> bool:
    """Whether this message of a topic's conversation is the main agent's note and not the user's words."""
    row = connection.execute(
        "SELECT 1 FROM explore_calls c JOIN explore_topics t ON t.id = c.topic_id"
        " JOIN bb_chat_bindings b ON b.chat_id = ? AND json_extract(b.scope, '$.kind') = 'topic'"
        " JOIN explore_topics own ON own.id = json_extract(b.scope, '$.topic_id')"
        " WHERE c.kind = 'open' AND coalesce(t.merged_into, t.id) = coalesce(own.merged_into, own.id)"
        " AND json_extract(c.details_json, '$.go') = 1"
        " AND (json_extract(c.details_json, '$.text') = ? OR EXISTS (SELECT 1 FROM"
        " json_each(coalesce(json_extract(c.details_json, '$.earlier'), '[]')) WHERE value = ?))",
        (chat_id, text.strip(), text.strip())).fetchone()
    return row is not None
