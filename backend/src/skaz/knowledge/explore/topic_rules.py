"""Which topic a search belongs to. The upgrade of old searches and every new search use the same rule.

SQL on an open connection only: the schema upgrade runs it before any service exists.

* A search from the Explore page has a topic. Weekly checks, searches made in an ordinary chat and
  research tasks have none.
* The same request again continues its topic. "Check novelty" continues the topic its papers came from.
"""
from __future__ import annotations

import json
import re
import sqlite3
from typing import Any

from ..ids import new_id, utc_now_ms

SHAPES = ("round", "pebble", "square", "drop", "hill", "clover", "flower", "star")
COLOURS = ("ink", "clay", "petrol", "plum", "moss", "ochre", "slate", "rose")
EYES = ("dot", "tall", "wide", "big", "near")
MAX_TITLE = 200


def topic_key(text: str | None) -> str:
    """The same words in the same order are the same request, whatever the case and punctuation."""
    return " ".join(re.findall(r"\w+", (text or "").casefold()))


def face(number: int) -> dict[str, str]:
    """Topics made one after another never look alike. The user may change the face later."""
    colour = (number + number // len(SHAPES)) * 3 % len(COLOURS)
    return {"shape": SHAPES[number % len(SHAPES)], "color": COLOURS[colour],
            "eyes": EYES[number % len(EYES)]}


def live_topic(connection: sqlite3.Connection, topic_id: str) -> str | None:
    """The topic itself, or the one it was merged into. ``None`` when there is no such topic."""
    row = connection.execute(
        "SELECT coalesce(merged_into, id) FROM explore_topics WHERE id = ?", (topic_id,)
    ).fetchone()
    return None if row is None else str(row[0])


def adopt_searches(connection: sqlite3.Connection) -> None:
    """Every search made before topics, oldest first, so a repeated request joins the first one."""
    rows = connection.execute(
        "SELECT r.id FROM explore_runs r JOIN explore_jobs j ON j.id = r.id WHERE r.topic_id IS NULL"
        " ORDER BY j.created_at, r.rowid"
    ).fetchall()
    for row in rows:
        place_run(connection, str(row[0]))


def place_run(connection: sqlite3.Connection, run_id: str, topic_id: str | None = None) -> str | None:
    """Put a saved search into its topic, a new one when none fits. Returns the topic."""
    row = connection.execute(
        "SELECT j.owner, j.title, j.created_at, r.task_id, r.request_json FROM explore_runs r"
        " JOIN explore_jobs j ON j.id = r.id WHERE r.id = ?", (run_id,)
    ).fetchone()
    owner, title, created_at, task_id, raw = tuple(row)
    request: dict[str, Any] = json.loads(raw)
    origin = (request.get("origin") or {}).get("kind")
    if owner != "explore" or task_id is not None or origin == "chat":
        return None
    query = str(request.get("query") or "").strip()
    found = (live_topic(connection, topic_id) if topic_id else None) \
        or _source_topic(connection, request.get("candidate_ids") or [], run_id) \
        or _same_request(connection, {topic_key(query), topic_key(title)} - {""})
    if found is None:
        found = _create(connection, title=title or query or "Untitled search", ask=query, now=created_at)
    connection.execute("UPDATE explore_runs SET topic_id = ? WHERE id = ?", (found, run_id))
    # A search in a topic that was put away brings it back.
    connection.execute("UPDATE explore_topics SET archived_at = NULL WHERE id = ?", (found,))
    return found


def _source_topic(connection: sqlite3.Connection, works: list[str], run_id: str) -> str | None:
    if not works:
        return None
    row = connection.execute(
        "SELECT r.topic_id FROM explore_completed_work w JOIN explore_runs r ON r.id = w.job_id"
        " WHERE w.stage = 'collect' AND w.candidate_id IN (SELECT value FROM json_each(?))"
        " AND r.topic_id IS NOT NULL AND r.id != ? ORDER BY w.completed_at DESC LIMIT 1",
        (json.dumps(list(works)), run_id),
    ).fetchone()
    return None if row is None else str(row[0])


def _same_request(connection: sqlite3.Connection, keys: set[str]) -> str | None:
    if not keys:
        return None
    named: list[tuple[str, str | None]] = []
    for row in connection.execute(
        "SELECT id, title, ask, past_titles_json FROM explore_topics WHERE merged_into IS NULL"
        " ORDER BY created_at DESC, rowid DESC"
    ):
        named += [(str(row[0]), name) for name in (row[1], row[2], *json.loads(row[3]))]
    named += [(str(row[0]), row[1]) for row in connection.execute(
        "SELECT topic_id, json_extract(request_json, '$.query') FROM explore_runs"
        " WHERE topic_id IS NOT NULL ORDER BY rowid DESC"
    )]
    return next((topic_id for topic_id, name in named if topic_key(name) in keys), None)


def _create(connection: sqlite3.Connection, *, title: str, ask: str, now: str) -> str:
    topic_id = new_id("topic")
    # rowid, not a count: a deleted topic must not make two neighbours look alike.
    number = connection.execute("SELECT coalesce(max(rowid), 0) + 1 FROM explore_topics").fetchone()[0]
    connection.execute(
        "INSERT INTO explore_topics(id, title, ask, face_json, created_at, updated_at)"
        " VALUES (?, ?, ?, ?, ?, ?)",
        (topic_id, title[:MAX_TITLE], ask, json.dumps(face(int(number))), now, now),
    )
    return topic_id


def rename_topic(connection: sqlite3.Connection, topic_id: str, title: str) -> None:
    """The former name still finds the topic. Its conversation carries the same name."""
    row = connection.execute(
        "SELECT title, ask, past_titles_json, chat_id FROM explore_topics WHERE id = ?", (topic_id,)
    ).fetchone()
    old, ask, raw, chat_id = tuple(row)
    if old == title:
        return
    past = [name for name in json.loads(raw) if name not in (old, title)]
    if topic_key(old) not in {topic_key(title), topic_key(ask)}:
        past.append(old)
    connection.execute(
        "UPDATE explore_topics SET title = ?, past_titles_json = ?, updated_at = ? WHERE id = ?",
        (title[:MAX_TITLE], json.dumps(past, ensure_ascii=False), utc_now_ms(), topic_id),
    )
    connection.execute("UPDATE chat_threads SET title = ? WHERE id = ?", (title[:MAX_TITLE], chat_id))


def follow_run_name(connection: sqlite3.Connection, run_id: str, old: str, new: str) -> None:
    """A topic still named after this search takes the search's new name."""
    row = connection.execute(
        "SELECT t.id FROM explore_runs r JOIN explore_topics t ON t.id = r.topic_id"
        " WHERE r.id = ? AND t.title = ?", (run_id, old[:MAX_TITLE])
    ).fetchone()
    if row is not None:
        rename_topic(connection, str(row[0]), new)


def drop_if_empty(connection: sqlite3.Connection, topic_id: str) -> None:
    """After its last search is deleted, a topic without a dossier and a conversation has nothing left."""
    connection.execute(
        "DELETE FROM explore_topics WHERE id = :id"
        " AND NOT EXISTS (SELECT 1 FROM explore_runs WHERE topic_id = :id)"
        " AND NOT EXISTS (SELECT 1 FROM explore_notes WHERE topic_id = :id)"
        " AND NOT EXISTS (SELECT 1 FROM explore_topics WHERE merged_into = :id)"
        " AND chat_id IS NULL", {"id": topic_id},
    )
