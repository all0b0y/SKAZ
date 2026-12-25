"""Rows of watched topics: whose time has come, which words are asked, what nobody opened, and the reports.

A check is an ordinary search run with ``watch`` in its request. ``brought`` is how many papers it put before
the user. A check that brought nothing is "quiet": no screen and no count of the topic knows about it.
"""
from __future__ import annotations

import json
import sqlite3
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime, time, timedelta
from itertools import zip_longest
from typing import Any, Literal

from ..ids import new_id, utc_now_ms
from ..science.ids import is_openalex_work
from ..store.database import KnowledgeDatabase
from .rounds import SEEDS, Round, words_round
from .store import READABLE, FindingRow, _finding
from .topic_rules import topic_key

Every = Literal["week", "day"]

#: The hour of the user's clock from which the catalogues are asked. The same for all topics: one message.
CHECK_HOUR = 8
#: Portions in a row that nobody opened: after them watching stops by itself.
MISSED = 3
#: Different requests of a topic that are watched, and rounds of words asked for one check.
REQUESTS = 3
WORD_ROUNDS = 4
#: A quiet check is kept while the next ones may find the same papers: they take over its verdicts.
KEEP_QUIET = timedelta(days=60)
_WATCH = "coalesce(json_extract(r.request_json, '$.watch'), 0)"
_BROUGHT = "coalesce(json_extract(r.request_json, '$.brought'), 0)"
#: For ``WHERE``: runs the user knows about.
LOUD = f"({_WATCH} = 0 OR {_BROUGHT} > 0)"


def next_check(every: Every, after: datetime) -> datetime:
    """The next Monday, or the next day, at the hour of the check."""
    day = after.astimezone().date()
    step = 1
    if every == "week":
        day, step = day + timedelta(days=-day.weekday() % 7), 7
    moment = datetime.combine(day, time(CHECK_HOUR)).astimezone()
    while moment <= after:
        day += timedelta(days=step)
        moment = datetime.combine(day, time(CHECK_HOUR)).astimezone()
    return moment


@dataclass(frozen=True)
class WatchedTopic:
    id: str
    title: str
    ask: str
    every: Every
    #: The catalogues were asked up to this moment.
    watched_at: datetime


@dataclass(frozen=True)
class Wanted:
    """What a check asks and measures papers against: the searches of the topic, newest first."""

    query: str
    rounds: list[Round]
    notes: list[dict[str, str]]


@dataclass(frozen=True)
class ReportRow:
    id: str
    created_at: str
    #: ``topics`` with the ``work_ids`` of each, ``quiet`` and ``asleep``.
    body: Mapping[str, Any]


@dataclass
class Outcome:
    """What the checks of one time came to."""

    quiet: list[WatchedTopic] = field(default_factory=list)
    asleep: list[WatchedTopic] = field(default_factory=list)


def _words(request: Mapping[str, Any]) -> list[list[str]]:
    rounds = [list(one["terms"]) for one in request.get("rounds") or () if one["terms"]]
    return rounds or [list(item["terms"]) for item in request.get("plan") or () if item.get("terms")]


def _named(topic: WatchedTopic) -> dict[str, str]:
    return {"topic_id": topic.id, "title": topic.title}


class WatchStore:
    def __init__(self, db: KnowledgeDatabase) -> None:
        self.db = db

    # -- whose time has come ---------------------------------------------------------------------------

    def due(self, now: datetime) -> list[WatchedTopic]:
        """Topics that are looked for new papers now, the one that waits longest first."""
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT id, title, ask, watch, watched_at FROM explore_topics WHERE watch IS NOT NULL"
                " AND watch_asleep_at IS NULL AND archived_at IS NULL AND merged_into IS NULL"
                " ORDER BY watched_at, rowid").fetchall()
        topics = [WatchedTopic(row["id"], row["title"], row["ask"], row["watch"],
                               datetime.fromisoformat(row["watched_at"].replace("Z", "+00:00")))
                  for row in rows]
        return [topic for topic in topics if next_check(topic.every, topic.watched_at) <= now]

    def unfinished(self, topic_id: str) -> str | None:
        """A check of the topic that was stopped halfway."""
        with self.db.read() as connection:
            row = connection.execute(
                "SELECT r.id FROM explore_runs r JOIN explore_jobs j ON j.id = r.id WHERE r.topic_id = ?"
                f" AND {_WATCH} = 1 AND j.state IN ('queued','running','paused')"
                " ORDER BY r.rowid DESC LIMIT 1",
                (topic_id,)).fetchone()
        return None if row is None else str(row[0])

    def wanted(self, topic: WatchedTopic) -> Wanted | None:
        """``None``: no search of the topic has chosen its words yet."""
        with self.db.read() as connection:
            rows = connection.execute(
                f"SELECT request_json FROM explore_runs r WHERE topic_id = ? AND {_WATCH} = 0"
                " ORDER BY rowid DESC LIMIT 40", (topic.id,)).fetchall()
            kept = [str(row[0]) for row in connection.execute(
                "SELECT f.work_id FROM explore_findings f JOIN explore_runs r ON r.id = f.run_id"
                " JOIN materials m ON m.id = f.material_id WHERE r.topic_id = ? GROUP BY f.work_id"
                " ORDER BY max(f.rowid) DESC LIMIT 20", (topic.id,))]
        requests: dict[str, dict[str, Any]] = {}
        for row in rows:
            request = json.loads(row[0])
            if _words(request):
                requests.setdefault(topic_key(str(request.get("query") or "")), request)
        newest = list(requests.values())[:REQUESTS]
        if not newest:
            return None
        # The broad words of every request come before the narrower ones of any.
        words = [terms for level in zip_longest(*map(_words, newest)) for terms in level if terms]
        rounds = [words_round(terms) for terms in dict.fromkeys(map(tuple, words))][:WORD_ROUNDS]
        if seeds := [work_id for work_id in kept if is_openalex_work(work_id)][:SEEDS]:
            rounds.append({"kind": "citations", "terms": [], "seeds": seeds, "cited": []})
        notes = {note["text"]: {"id": note["id"], "text": note["text"]}
                 for request in newest for note in request.get("notes") or ()}
        query = "; ".join(filter(None, (str(request.get("query") or "") for request in newest)))
        return Wanted(query or topic.ask or topic.title, rounds, list(notes.values())[:5])

    def looked(self, topic_id: str, until: str) -> None:
        with self.db.write() as connection:
            connection.execute("UPDATE explore_topics SET watched_at = ? WHERE id = ?", (until, topic_id))

    def forget_quiet(self, now: datetime) -> None:
        """Checks that found nothing to show are not kept for ever."""
        with self.db.write() as connection:
            connection.execute(
                f"DELETE FROM explore_jobs WHERE id IN (SELECT r.id FROM explore_runs r WHERE {_WATCH} = 1"
                f" AND NOT EXISTS (SELECT 1 FROM explore_findings f WHERE f.run_id = r.id"
                f" AND f.label != 'covered' AND {READABLE}))"
                " AND state NOT IN ('queued','running','paused') AND datetime(created_at) < datetime(?)",
                ((now - KEEP_QUIET).isoformat(),))

    # -- what nobody opened ----------------------------------------------------------------------------

    def unopened_papers(self, topic_id: str) -> list[FindingRow]:
        """Papers that watching put before the user and that were not opened yet."""
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT f.* FROM explore_findings f JOIN explore_runs r ON r.id = f.run_id"
                " LEFT JOIN explore_work_states s ON s.work_id = f.work_id"
                f" WHERE r.topic_id = ? AND {_WATCH} = 1 AND f.label != 'covered' AND {READABLE}"
                " AND json_extract(f.details_json, '$.portion') IS NOT NULL"
                " AND json_extract(f.details_json, '$.same_as') IS NULL"
                " AND s.seen_at IS NULL AND s.dismissed_at IS NULL AND f.material_id IS NULL",
                (topic_id,)).fetchall()
        return [_finding(row) for row in rows]

    def missed(self, topic_id: str) -> int:
        """Portions in a row, up to the newest, of which the user opened nothing."""
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT max(s.seen_at IS NOT NULL OR s.dismissed_at IS NOT NULL OR f.material_id IS NOT NULL)"
                " AS opened FROM explore_runs r JOIN explore_jobs j ON j.id = r.id"
                " JOIN explore_topics t ON t.id = r.topic_id"
                " LEFT JOIN explore_findings f ON f.run_id = r.id AND f.label != 'covered'"
                " LEFT JOIN explore_work_states s ON s.work_id = f.work_id"
                f" WHERE r.topic_id = ? AND {_WATCH} = 1 AND {_BROUGHT} > 0 AND j.created_at >= t.watch_from"
                " GROUP BY r.id ORDER BY j.created_at DESC, r.rowid DESC", (topic_id,)).fetchall()
        return next((index for index, row in enumerate(rows) if row["opened"]), len(rows))

    # -- the one message -------------------------------------------------------------------------------

    def report(self, outcome: Outcome) -> ReportRow | None:
        """Everything watching brought and has not told yet. Nothing new: no message."""
        now = utc_now_ms()
        with self.db.write() as connection:
            rows = connection.execute(
                "SELECT r.id, r.topic_id, t.title, f.work_id FROM explore_runs r"
                " JOIN explore_topics t ON t.id = r.topic_id JOIN explore_findings f ON f.run_id = r.id"
                f" WHERE {_WATCH} = 1 AND {_BROUGHT} > 0 AND json_extract(r.request_json, '$.told') IS NULL"
                " AND json_extract(f.details_json, '$.portion') IS NOT NULL"
                " ORDER BY r.rowid, f.rowid").fetchall()
            topics: dict[str, dict[str, Any]] = {}
            for row in rows:
                named = {"topic_id": row["topic_id"], "title": row["title"], "work_ids": []}
                topics.setdefault(row["topic_id"], named)["work_ids"].append(row["work_id"])
            connection.executemany(
                "UPDATE explore_runs SET request_json = json_set(request_json, '$.told', ?) WHERE id = ?",
                [(now, run_id) for run_id in {row["id"] for row in rows}])
            connection.executemany("UPDATE explore_topics SET watch_asleep_at = ? WHERE id = ?",
                                   [(now, topic.id) for topic in outcome.asleep])
            if not topics and not outcome.asleep:
                return None
            body = {"topics": list(topics.values()), "quiet": [_named(topic) for topic in outcome.quiet],
                    "asleep": [_named(topic) for topic in outcome.asleep]}
            report_id = new_id("report")
            connection.execute("INSERT INTO explore_reports(id, body_json, created_at) VALUES (?, ?, ?)",
                               (report_id, json.dumps(body, ensure_ascii=False), now))
        return ReportRow(report_id, now, body)

    def show(self, chat_id: str) -> list[ReportRow]:
        """The reports of a conversation. One that no conversation has shown joins this one."""
        with self.db.write() as connection:
            connection.execute("UPDATE explore_reports SET chat_id = ? WHERE chat_id IS NULL AND EXISTS"
                               " (SELECT 1 FROM chat_threads WHERE id = ?)", (chat_id, chat_id))
            return self._reports(connection, chat_id)

    def reports(self, chat_id: str) -> list[ReportRow]:
        with self.db.read() as connection:
            return self._reports(connection, chat_id)

    @staticmethod
    def _reports(connection: sqlite3.Connection, chat_id: str) -> list[ReportRow]:
        rows: Sequence[sqlite3.Row] = connection.execute(
            "SELECT id, created_at, body_json FROM explore_reports WHERE chat_id = ?"
            " ORDER BY created_at DESC, rowid DESC LIMIT 20", (chat_id,)).fetchall()
        return [ReportRow(row["id"], row["created_at"], json.loads(row["body_json"])) for row in rows][::-1]
