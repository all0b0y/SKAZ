"""0.4.0 explore storage contract. JSON shapes are the matching Kb models.

v2 (EX3, Explore v2): ``explore_work_states`` keeps what the user did with a work across searches — opened
(Seen) or «Not for me» (Dismissed) — by its science work id, so a second search shows it as already seen.

v4: a dismissed work also keeps what names it in other catalogues (``paper_json``: DOI, arXiv id, title, first
author, year), so it does not return under another id, even after the search that found it is deleted.

v5: topics. A search belongs to a topic, a topic has one conversation and a dossier of notes, and every
earlier search from the Explore page becomes a topic (``explore.topic_rules``).

v6: ``explore_calls``: whom the main agent called, what it asked or did for the user, and what came back.

v7: a topic can be watched for new papers, and ``explore_reports`` keeps the one message about all watched
topics. A removed paper keeps the reason, the topic it was removed from and its gist (``paper_json``). A line
of a dossier can hold a canvas. ``explore_calls`` leaves the kinds of a step to ``KbCallKind``.

v8: ``explore_nights``: what a night did in a dossier, so that the user can take it back.
"""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Callable

from ...explore.topic_rules import adopt_searches
from ...science.ids import gist_of, paper_trace

NAME = "explore"
VERSION = 8

_TOPICS = """
CREATE TABLE IF NOT EXISTS explore_topics (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    -- Earlier names, newest last. The user may ask for the topic by any of them.
    past_titles_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(past_titles_json)),
    -- What the user wanted to find out, in their words.
    ask TEXT NOT NULL DEFAULT '',
    face_json TEXT NOT NULL CHECK(json_valid(face_json)),
    chat_id TEXT REFERENCES chat_threads(id) ON DELETE SET NULL,
    pinned_at TEXT,
    archived_at TEXT,
    -- A merged topic stays as a signpost: its conversation still opens and leads to the other topic.
    merged_into TEXT REFERENCES explore_topics(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    -- How often new papers are looked for, since when, and up to which moment the catalogues were asked.
    watch TEXT CHECK(watch IN ('week','day')),
    watch_from TEXT,
    watched_at TEXT,
    -- Nobody opened what watching brought, so it stopped by itself.
    watch_asleep_at TEXT
);
CREATE INDEX IF NOT EXISTS explore_topics_merged ON explore_topics(merged_into);
-- The dossier. A line is never rewritten: a new version replaces it and the old one is ended.
-- ``block_json`` is a canvas the user kept from an answer, as the agent wrote it.
CREATE TABLE IF NOT EXISTS explore_notes (
    id TEXT PRIMARY KEY,
    topic_id TEXT NOT NULL REFERENCES explore_topics(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('known','unclear','saved')),
    text TEXT NOT NULL,
    -- Papers the line rests on: work id, title, link. They outlive a removed paper and its search.
    papers_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(papers_json)),
    author TEXT NOT NULL CHECK(author IN ('specialist','user','night')),
    replaces TEXT REFERENCES explore_notes(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    ended_at TEXT,
    block_json TEXT CHECK(block_json IS NULL OR json_valid(block_json))
);
CREATE INDEX IF NOT EXISTS explore_notes_topic ON explore_notes(topic_id, ended_at);
CREATE INDEX IF NOT EXISTS explore_notes_replaces ON explore_notes(replaces);
"""
_CALLS = """
-- What the main agent remembers: whom it asked, what it did for the user and what it got. The topic itself
-- is not told about a one-time question, so this table is the only place that has it.
CREATE TABLE IF NOT EXISTS explore_calls (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
    -- The user's message it was done for.
    request_id TEXT NOT NULL,
    -- ``KbCallKind``.
    kind TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('running','waiting','done','failed','undone')),
    topic_id TEXT REFERENCES explore_topics(id) ON DELETE SET NULL,
    details_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(details_json)),
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS explore_calls_chat ON explore_calls(chat_id, created_at);
CREATE INDEX IF NOT EXISTS explore_calls_topic ON explore_calls(topic_id);
"""
_REPORTS = """
-- One message about all watched topics: which of them have new papers and which fell asleep.
CREATE TABLE IF NOT EXISTS explore_reports (
    id TEXT PRIMARY KEY,
    -- The conversation with the main agent that has shown it. It stays there.
    chat_id TEXT REFERENCES chat_threads(id) ON DELETE CASCADE,
    body_json TEXT NOT NULL CHECK(json_valid(body_json)),
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS explore_reports_chat ON explore_reports(chat_id, created_at);
"""
_NIGHTS = """
-- A night of a dossier. The text of a line stays in ``explore_notes``: a night only ends lines.
CREATE TABLE IF NOT EXISTS explore_nights (
    id TEXT PRIMARY KEY,
    topic_id TEXT NOT NULL REFERENCES explore_topics(id) ON DELETE CASCADE,
    at TEXT NOT NULL,
    -- Ids of the lines it has looked at. Only a line that is not among them is a reason for another night.
    seen_json TEXT NOT NULL CHECK(json_valid(seen_json)),
    -- ``did``, the ``line`` that went, ``by`` which one, and the version of that one it ``made``, if any.
    changes_json TEXT NOT NULL CHECK(json_valid(changes_json)),
    undone_at TEXT
);
CREATE INDEX IF NOT EXISTS explore_nights_topic ON explore_nights(topic_id);
"""
_STATE_TOPIC = "topic_id TEXT REFERENCES explore_topics(id) ON DELETE SET NULL"
_RUN_TOPIC = "topic_id TEXT REFERENCES explore_topics(id) ON DELETE SET NULL"
_RUN_TOPIC_INDEX = "CREATE INDEX IF NOT EXISTS explore_runs_topic ON explore_runs(topic_id);"

SQL = _TOPICS + _CALLS + _REPORTS + _NIGHTS + f"""
CREATE TABLE IF NOT EXISTS explore_jobs (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL CHECK(owner IN ('explore','research','links','weekly','repeats')),
    state TEXT NOT NULL CHECK(state IN ('queued','running','paused','done','cancelled','error')),
    stage TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    stop_reason TEXT,
    decision_provider TEXT,
    retry_at TEXT,
    budget_json TEXT NOT NULL CHECK(json_valid(budget_json)),
    counters_json TEXT NOT NULL CHECK(json_valid(counters_json)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS explore_checkpoints (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES explore_jobs(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK(revision >= 1),
    stage TEXT NOT NULL,
    cursor TEXT,
    completed_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(completed_ids_json)),
    pending_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(pending_ids_json)),
    saved_at TEXT NOT NULL,
    UNIQUE(job_id, revision)
);
CREATE TABLE IF NOT EXISTS explore_completed_work (
    job_id TEXT NOT NULL REFERENCES explore_jobs(id) ON DELETE CASCADE,
    candidate_id TEXT NOT NULL,
    stage TEXT NOT NULL,
    result_json TEXT NOT NULL CHECK(json_valid(result_json)),
    completed_at TEXT NOT NULL,
    PRIMARY KEY(job_id, candidate_id, stage)
);
CREATE TABLE IF NOT EXISTS explore_runs (
    id TEXT PRIMARY KEY REFERENCES explore_jobs(id) ON DELETE CASCADE,
    area_id TEXT,
    task_id TEXT,
    request_json TEXT NOT NULL CHECK(json_valid(request_json)),
    {_RUN_TOPIC}
);
{_RUN_TOPIC_INDEX}
CREATE TABLE IF NOT EXISTS explore_findings (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES explore_runs(id) ON DELETE CASCADE,
    task_id TEXT,
    area_id TEXT,
    -- The work as found is kept in details_json; B1's science_works cache is not a dependency (B2).
    work_id TEXT NOT NULL,
    channel TEXT NOT NULL CHECK(channel IN ('continues','branches','search')),
    label TEXT NOT NULL CHECK(label IN ('new','extends','contradicts','branch','covered')),
    reason TEXT NOT NULL,
    theses_json TEXT NOT NULL CHECK(json_valid(theses_json)),
    details_json TEXT NOT NULL CHECK(json_valid(details_json)),
    material_id TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(run_id, work_id)
);
CREATE INDEX IF NOT EXISTS explore_findings_scope ON explore_findings(task_id, area_id, created_at);
CREATE INDEX IF NOT EXISTS explore_findings_work ON explore_findings(work_id);
CREATE TABLE IF NOT EXISTS explore_readings (
    id TEXT PRIMARY KEY,
    finding_id TEXT NOT NULL REFERENCES explore_findings(id) ON DELETE CASCADE,
    chat_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK(mode IN ('brief_tour','deep_dive','notes')),
    text_kind TEXT NOT NULL CHECK(text_kind IN ('tei','arxiv_html','open_page','abstract_only')),
    material_id TEXT,
    started_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS explore_work_states (
    work_id TEXT PRIMARY KEY,
    seen_at TEXT,
    dismissed_at TEXT,
    paper_json TEXT,
    reason TEXT,
    {_STATE_TOPIC}
);
"""


def _v2(connection: sqlite3.Connection) -> None:
    """Idempotent: the table may already exist when a start was cut before the version row (R2-02)."""
    connection.execute(
        "CREATE TABLE IF NOT EXISTS explore_work_states (work_id TEXT PRIMARY KEY, seen_at TEXT,"
        " dismissed_at TEXT)"
    )


def _v3(connection: sqlite3.Connection) -> None:
    """Look up manual publication corrections by work when a new search finds it again."""
    connection.execute("CREATE INDEX IF NOT EXISTS explore_findings_work ON explore_findings(work_id)")


def _v4(connection: sqlite3.Connection) -> None:
    """Works dismissed before v4 take their identity from a finding, while one is still kept."""
    if "paper_json" not in {row[1] for row in connection.execute("PRAGMA table_info(explore_work_states)")}:
        connection.execute("ALTER TABLE explore_work_states ADD COLUMN paper_json TEXT")
    rows = connection.execute(
        "SELECT s.work_id, json_extract(f.details_json, '$.work') FROM explore_work_states s"
        " JOIN explore_findings f ON f.work_id = s.work_id"
        " WHERE s.dismissed_at IS NOT NULL AND s.paper_json IS NULL GROUP BY s.work_id"
    ).fetchall()
    connection.executemany(
        "UPDATE explore_work_states SET paper_json = ? WHERE work_id = ?",
        [
            (json.dumps(paper_trace(json.loads(work)), ensure_ascii=False), work_id)
            for work_id, work in rows
            if work
        ],
    )


def _v5(connection: sqlite3.Connection) -> None:
    """Topics, and a topic for every search made before them. A repeat finds nothing left to do."""
    connection.executescript(_TOPICS)
    if "topic_id" not in {row[1] for row in connection.execute("PRAGMA table_info(explore_runs)")}:
        connection.execute(f"ALTER TABLE explore_runs ADD COLUMN {_RUN_TOPIC}")
    connection.executescript(_RUN_TOPIC_INDEX)
    adopt_searches(connection)


def _v6(connection: sqlite3.Connection) -> None:
    connection.executescript(_CALLS)


def _add_columns(connection: sqlite3.Connection, table: str, *columns: str) -> None:
    there = {row[1] for row in connection.execute(f"PRAGMA table_info({table})")}
    for column in columns:
        if column.split(" ", 1)[0] not in there:
            connection.execute(f"ALTER TABLE {table} ADD COLUMN {column}")


def _v7(connection: sqlite3.Connection) -> None:
    """Every part of it finds its own work done after a start that was cut."""
    _add_columns(connection, "explore_topics", "watch TEXT CHECK(watch IN ('week','day'))", "watch_from TEXT",
                 "watched_at TEXT", "watch_asleep_at TEXT")
    _add_columns(connection, "explore_notes",
                 "block_json TEXT CHECK(block_json IS NULL OR json_valid(block_json))")
    _add_columns(connection, "explore_work_states", "reason TEXT", _STATE_TOPIC)
    connection.executescript(_REPORTS)
    calls = connection.execute("SELECT sql FROM sqlite_master WHERE name = 'explore_calls'").fetchone()
    if calls is not None and "CHECK(kind" in calls[0]:
        connection.executescript(
            "BEGIN; DROP TABLE IF EXISTS explore_calls_v7;"
            + _CALLS.split("CREATE INDEX", 1)[0].replace("explore_calls", "explore_calls_v7")
            + "INSERT INTO explore_calls_v7 SELECT id, chat_id, request_id, kind, state, topic_id,"
            " details_json, created_at FROM explore_calls ORDER BY rowid; DROP TABLE explore_calls;"
            " ALTER TABLE explore_calls_v7 RENAME TO explore_calls;" + _CALLS + "COMMIT;")
    _trace_removed(connection)


def _trace_removed(connection: sqlite3.Connection) -> None:
    """Papers removed before v7 take their topic and gist from the search that found them, if it is kept."""
    rows = connection.execute(
        "SELECT s.work_id, s.paper_json, f.theses_json, r.topic_id FROM explore_work_states s"
        " JOIN explore_findings f ON f.rowid = (SELECT max(n.rowid) FROM explore_findings n"
        "   JOIN explore_runs o ON o.id = n.run_id WHERE n.work_id = s.work_id AND o.topic_id IS NOT NULL)"
        " JOIN explore_runs r ON r.id = f.run_id WHERE s.dismissed_at IS NOT NULL AND s.topic_id IS NULL"
    ).fetchall()
    for work_id, paper, theses, topic_id in rows:
        trace = {**json.loads(paper or "{}"), "gist": gist_of(json.loads(theses))}
        connection.execute("UPDATE explore_work_states SET paper_json = ?, topic_id = ? WHERE work_id = ?",
                           (json.dumps(trace, ensure_ascii=False), topic_id, work_id))


def _v8(connection: sqlite3.Connection) -> None:
    connection.executescript(_NIGHTS)


UPGRADES: dict[int, Callable[[sqlite3.Connection], None]] = {
    2: _v2, 3: _v3, 4: _v4, 5: _v5, 6: _v6, 7: _v7, 8: _v8}
