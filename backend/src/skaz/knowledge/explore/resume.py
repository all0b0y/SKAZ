"""Where the user stopped: the last topic they wrote about, not the one a search has just finished in."""
from __future__ import annotations

import sqlite3
from datetime import UTC, datetime, timedelta
from itertools import pairwise
from typing import Any

from .calls import from_agent
from .topic_store import _BOUND

#: After a longer pause the last topic is no longer the likely one.
LONG_AGO = timedelta(days=14)
_LOOK_BACK = 60
_QUESTION_CHARS = 200


def _local(stamp: str) -> datetime:
    return datetime.fromisoformat(stamp.replace("Z", "+00:00")).astimezone()


def where_stopped(connection: sqlite3.Connection, now: datetime | None = None) -> dict[str, Any] | None:
    """The user's own questions in topics and through the main agent, the newest first."""
    rows = connection.execute(
        f"SELECT * FROM (SELECT b.topic_id, e.asked_at, e.question, e.chat_id FROM ({_BOUND}) b"
        " JOIN chat_exchanges e ON e.chat_id = b.chat_id"
        " UNION ALL SELECT coalesce(t.merged_into, t.id), c.created_at,"
        " json_extract(c.details_json, '$.text'), NULL FROM explore_calls c"
        " JOIN explore_topics t ON t.id = c.topic_id WHERE c.kind = 'ask' AND c.state = 'done') said"
        " JOIN (SELECT id, title FROM explore_topics"
        " WHERE archived_at IS NULL AND merged_into IS NULL) live"
        " ON live.id = said.topic_id ORDER BY julianday(said.asked_at) DESC LIMIT ?",
        (_LOOK_BACK,)).fetchall()
    said = [row for row in rows
            if row["chat_id"] is None or not from_agent(connection, row["chat_id"], row["question"])]
    if not said:
        return None
    newest = said[0]
    day = _local(newest["asked_at"]).date()
    that_day = [row["topic_id"] for row in said if _local(row["asked_at"]).date() == day]
    turns = sum(1 for one, other in pairwise(that_day) if one != other)
    topics = dict.fromkeys(row["topic_id"] for row in said)
    others = [topic for topic in topics if topic != newest["topic_id"]]
    pause = (now or datetime.now(UTC)) - _local(newest["asked_at"])
    # One switch is a move to another topic. Going back and forth means both were being worked on.
    return {
        "topic_id": newest["topic_id"], "title": newest["title"],
        "last_question": str(newest["question"])[:_QUESTION_CHARS],
        "when": f"{_local(newest['asked_at']):%Y-%m-%d}", "others": others[:2],
        "unsure": bool(others) and (turns >= 2 or pause > LONG_AGO),
    }
