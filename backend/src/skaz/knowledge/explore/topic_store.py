"""Rows of topics and their dossiers. Blocking repository, like ``ExploreStore``."""
from __future__ import annotations

import json
import sqlite3
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from ..answer_blocks.canvas import KbCanvasBlock
from ..api.schemas_topics import (
    KbAsidePaper,
    KbExploreFunnel,
    KbExploreOverview,
    KbExploreShown,
    KbTopic,
    KbTopicCounts,
    KbTopicFace,
    KbTopicNote,
    KbTopicPaperRef,
    KbTopicState,
    KbTopicUpdate,
    KbTopicWatch,
)
from ..errors import KnowledgeError, NotFound
from ..ids import new_id, utc_now_ms
from ..store.database import KnowledgeDatabase
from .store import _FOR_YOU, READABLE, FindingRow, _finding
from .topic_rules import live_topic, rename_topic
from .watch_store import LOUD, next_check

#: A dossier is one page. Lines above this are merged or removed first.
MAX_NOTES = 60
#: Papers behind the charts of the entrance. Older ones would not change what the charts say.
MAX_OVERVIEW = 1_500
#: Findings that count as papers of a topic: fresh for the wiki, with something to read, and shown already.
_SHOWN = f"f.label != 'covered' AND {READABLE}"
_ADDED = ("EXISTS (SELECT 1 FROM explore_findings a JOIN materials m ON m.id = a.material_id"
          " WHERE a.work_id = f.work_id)")
_PAPERS = f"""
    SELECT r.topic_id, f.work_id, {_ADDED} AS added, max(s.dismissed_at IS NOT NULL) AS dismissed,
           max(s.seen_at IS NOT NULL) AS seen
    FROM explore_findings f JOIN explore_runs r ON r.id = f.run_id
    LEFT JOIN explore_work_states s ON s.work_id = f.work_id
    WHERE r.topic_id IS NOT NULL AND {_SHOWN} GROUP BY r.topic_id, f.work_id
"""
_BOUND = """
    SELECT b.chat_id, coalesce(t.merged_into, t.id) AS topic_id, c.created_at
    FROM bb_chat_bindings b JOIN explore_topics t ON t.id = json_extract(b.scope, '$.topic_id')
    JOIN chat_threads c ON c.id = b.chat_id WHERE json_extract(b.scope, '$.kind') = 'topic'
"""


class TopicConflict(KnowledgeError):
    status_code = 409


@dataclass(frozen=True)
class NoteRow:
    note: KbTopicNote
    topic_id: str
    ended: bool


def _when(stamp: str) -> datetime:
    return datetime.fromisoformat(stamp.replace("Z", "+00:00"))


def _watch(row: sqlite3.Row, held: str | None) -> KbTopicWatch | None:
    if row["watch"] is None:
        return None
    asleep = row["watch_asleep_at"] is not None
    return KbTopicWatch(every=row["watch"], asleep=asleep, held_by=held,  # type: ignore[arg-type]
                        next_at=None if asleep else next_check(row["watch"], _when(row["watched_at"])))


def _note(row: sqlite3.Row) -> NoteRow:
    return NoteRow(
        KbTopicNote(id=row["id"], kind=row["kind"], text=row["text"], papers=json.loads(row["papers_json"]),
                    author=row["author"], replaces=row["replaces"], created_at=row["created_at"],
                    canvas=json.loads(row["block_json"]) if row["block_json"] else None),
        row["topic_id"], row["ended_at"] is not None,
    )


def _aside(row: sqlite3.Row) -> KbAsidePaper:
    paper = json.loads(row["paper_json"])
    named = paper_ref({**paper, "id": row["work_id"]})
    arxiv = paper.get("arxiv_id")
    return KbAsidePaper(
        work_id=named.work_id, title=named.title,
        url=f"https://arxiv.org/abs/{arxiv}" if arxiv else named.url,
        author=next(iter(paper.get("authors") or ()), None),
        year=(paper.get("publication") or {}).get("year"),
        gist=paper.get("gist") or "", reason=row["reason"] or "", at=_when(row["dismissed_at"]))


class TopicStore:
    def __init__(self, db: KnowledgeDatabase) -> None:
        self.db = db

    # -- topics ----------------------------------------------------------------------------------------

    def resolve(self, topic_id: str) -> str:
        """The topic, or the one it was merged into."""
        with self.db.read() as connection:
            return self._live(connection, topic_id)

    @staticmethod
    def _live(connection: sqlite3.Connection, topic_id: str) -> str:
        found = live_topic(connection, topic_id)
        if found is None:
            raise NotFound("This topic wasn't found.")
        return found

    def topics(self, *, archived: bool | None = None) -> list[KbTopic]:
        """Pinned first, then by the last thing that happened. ``None``: archived ones as well."""
        with self.db.read() as connection:
            rows = connection.execute("SELECT * FROM explore_topics WHERE merged_into IS NULL").fetchall()
            papers = {row[0]: row for row in connection.execute(
                "SELECT topic_id, count(*) AS papers, sum(added) AS added,"
                " sum(NOT added AND dismissed) AS dismissed,"
                " sum(NOT added AND NOT dismissed AND seen) AS seen,"
                f" sum(NOT added AND NOT dismissed AND NOT seen) AS new FROM ({_PAPERS}) GROUP BY topic_id"
            )}
            runs: dict[str, list[sqlite3.Row]] = {}
            for row in connection.execute(
                f"SELECT r.topic_id, j.state, j.stop_reason, j.updated_at, {LOUD} AS loud,"
                " coalesce(json_extract(j.counters_json, '$.checked'), 0) AS found"
                " FROM explore_runs r JOIN explore_jobs j ON j.id = r.id WHERE r.topic_id IS NOT NULL"
                " ORDER BY j.created_at DESC, r.rowid DESC"
            ):
                runs.setdefault(row["topic_id"], []).append(row)
            asked = dict(connection.execute(
                f"SELECT c.topic_id, max(e.asked_at) FROM ({_BOUND}) c"
                " JOIN chat_exchanges e ON e.chat_id = c.chat_id GROUP BY c.topic_id"
            ).fetchall())
        items = [self._view(row, papers.get(row["id"]), runs.get(row["id"], []), asked.get(row["id"]))
                 for row in rows if archived is None or archived == (row["archived_at"] is not None)]
        items.sort(key=lambda item: (item.pinned, item.active_at, item.created_at), reverse=True)
        return items

    def overview(self) -> KbExploreOverview:
        """What the entrance of Explore draws: every paper once per topic, and what each step kept."""
        live = "t.merged_into IS NULL AND t.archived_at IS NULL"
        with self.db.read() as connection:
            papers = connection.execute(f"""
                SELECT r.topic_id, f.work_id, min(f.created_at) AS found_at, max({_SHOWN}) AS shown,
                       max({_ADDED}) AS added, max(s.dismissed_at IS NOT NULL) AS dismissed,
                       json_extract(f.details_json, '$.work.title') AS title,
                       json_extract(f.details_json, '$.work.publication.year') AS year
                FROM explore_findings f JOIN explore_runs r ON r.id = f.run_id
                JOIN explore_topics t ON t.id = r.topic_id
                LEFT JOIN explore_work_states s ON s.work_id = f.work_id
                WHERE {live} GROUP BY r.topic_id, f.work_id ORDER BY found_at DESC, f.work_id LIMIT ?
                """, (MAX_OVERVIEW,)).fetchall()
            shown = dict(connection.execute(
                f"SELECT topic_id, count(*) FROM ({_PAPERS}) GROUP BY topic_id").fetchall())
            steps = connection.execute(f"""
                SELECT t.id, sum(coalesce(json_extract(j.counters_json, '$.checked'), 0)) AS found,
                       sum(coalesce(json_extract(j.counters_json, '$.on_topic'), 0)) AS on_topic,
                       sum(coalesce(json_extract(j.counters_json, '$.novelty_checked'), 0)) AS compared
                FROM explore_topics t JOIN explore_runs r ON r.topic_id = t.id
                JOIN explore_jobs j ON j.id = r.id WHERE {live} GROUP BY t.id
                """).fetchall()
        return KbExploreOverview(
            papers=[KbExploreShown(
                work_id=row["work_id"], topic_id=row["topic_id"], title=row["title"] or "Untitled",
                year=row["year"], found_at=row["found_at"],
                state="added" if row["added"] else "compared" if not row["shown"]
                else "dismissed" if row["dismissed"] else "shown",
            ) for row in papers],
            funnel=[KbExploreFunnel(topic_id=row["id"], found=row["found"], on_topic=row["on_topic"],
                                    compared=row["compared"], shown=shown.get(row["id"], 0))
                    for row in steps],
        )

    def topic(self, topic_id: str) -> KbTopic:
        live = self.resolve(topic_id)
        return next(item for item in self.topics() if item.id == live)

    @staticmethod
    def _view(row: sqlite3.Row, papers: sqlite3.Row | None, runs: Sequence[sqlite3.Row],
              asked: str | None) -> KbTopic:
        # A check of a watched topic is not the user's search until it brings something.
        held = next((run["stop_reason"] for run in runs
                     if not run["loud"] and run["state"] == "paused"), None)
        runs = [run for run in runs if run["loud"]]
        states = {str(run["state"]) for run in runs}
        # A search that has compared its fifteen papers is over until the user asks for more.
        newest = "" if not runs or runs[0]["stop_reason"] == "budget" else str(runs[0]["state"])
        state: KbTopicState = "searching" if states & {"queued", "running"} else (
            "paused" if newest == "paused" else "failed" if newest == "error" else "idle")
        stamps = [_when(stamp) for stamp in (row["updated_at"], asked, *(run["updated_at"] for run in runs))
                  if stamp]
        return KbTopic(
            id=row["id"], title=row["title"], past_titles=json.loads(row["past_titles_json"]),
            ask=row["ask"], face=KbTopicFace.model_validate_json(row["face_json"]),
            pinned=row["pinned_at"] is not None, archived=row["archived_at"] is not None,
            chat_id=row["chat_id"], state=state,
            counts=KbTopicCounts(
                searches=len(runs), found=sum(int(run["found"]) for run in runs),
                **{name: int(papers[name]) if papers else 0
                   for name in ("papers", "new", "seen", "added", "dismissed")},
            ),
            watch=_watch(row, held),
            created_at=row["created_at"], active_at=max(stamps), asked_at=_when(asked) if asked else None,
        )

    def update(self, topic_id: str, body: KbTopicUpdate) -> None:
        now = utc_now_ms()
        with self.db.write() as connection:
            live = self._live(connection, topic_id)
            if body.title is not None:
                rename_topic(connection, live, body.title)
            changes: dict[str, Any] = {}
            if body.ask is not None:
                changes["ask"] = body.ask
            if body.face is not None:
                changes["face_json"] = body.face.model_dump_json()
            for column, on in (("pinned_at", body.pinned), ("archived_at", body.archived)):
                if on is not None:
                    changes[column] = now if on else None
            if body.watch is not None:
                changes |= self._watching(connection, live, body.watch, now)
            for column, value in changes.items():
                connection.execute(f"UPDATE explore_topics SET {column} = ? WHERE id = ?", (value, live))

    @staticmethod
    def _watching(connection: sqlite3.Connection, topic_id: str, watch: str, now: str) -> dict[str, Any]:
        if watch == "off":
            return {"watch": None, "watch_asleep_at": None}
        awake = connection.execute("SELECT 1 FROM explore_topics WHERE id = ? AND watch IS NOT NULL"
                                   " AND watch_asleep_at IS NULL", (topic_id,)).fetchone()
        begun = {} if awake else {"watch_from": now, "watched_at": now, "watch_asleep_at": None}
        return {"watch": watch, **begun}

    def merge(self, topic_id: str, into: str) -> str:
        """Searches and dossier move. The merged topic stays only as a signpost for its conversation."""
        with self.db.write() as connection:
            source, target = self._live(connection, topic_id), self._live(connection, into)
            if source == target:
                raise TopicConflict("These are already one topic.")
            names = {row[0]: (row[1], json.loads(row[2])) for row in connection.execute(
                "SELECT id, title, past_titles_json FROM explore_topics WHERE id IN (?, ?)",
                (source, target))}
            (title, past), (old_title, old_past) = names[target], names[source]
            kept = [name for name in dict.fromkeys([*past, *old_past, old_title]) if name != title]
            connection.execute("UPDATE explore_runs SET topic_id = ? WHERE topic_id = ?", (target, source))
            connection.execute("UPDATE explore_notes SET topic_id = ? WHERE topic_id = ?", (target, source))
            connection.execute("UPDATE explore_nights SET topic_id = ? WHERE topic_id = ?", (target, source))
            connection.execute("UPDATE explore_work_states SET topic_id = ? WHERE topic_id = ?",
                               (target, source))
            # The topic goes on being watched when either of them was.
            connection.execute(
                "UPDATE explore_topics SET (watch, watch_from, watched_at, watch_asleep_at) = (SELECT watch,"
                " watch_from, watched_at, watch_asleep_at FROM explore_topics WHERE id = ?)"
                " WHERE id = ? AND (watch IS NULL OR (watch_asleep_at IS NOT NULL AND EXISTS ("
                " SELECT 1 FROM explore_topics WHERE id = ? AND watch IS NOT NULL"
                " AND watch_asleep_at IS NULL)))", (source, target, source))
            connection.execute("UPDATE explore_topics SET merged_into = ? WHERE id = ? OR merged_into = ?",
                               (target, source, source))
            connection.execute(
                "UPDATE explore_topics SET past_titles_json = ?, archived_at = NULL, updated_at = ?"
                " WHERE id = ?", (json.dumps(kept, ensure_ascii=False), utc_now_ms(), target))
        return target

    def run_ids(self, topic_id: str, *, quiet: bool = False) -> list[str]:
        """Searches of the topic, the newest first. ``quiet``: also checks that brought nothing."""
        with self.db.read() as connection:
            return [str(row[0]) for row in connection.execute(
                "SELECT r.id FROM explore_runs r JOIN explore_jobs j ON j.id = r.id WHERE r.topic_id = ?"
                f" AND {'1' if quiet else LOUD}"
                " ORDER BY j.created_at DESC, r.rowid DESC", (topic_id,))]

    def chat_ids(self, topic_id: str) -> list[str]:
        """Every conversation bound to the topic, also those of topics merged into it."""
        with self.db.read() as connection:
            rows = connection.execute(
                f"SELECT chat_id FROM ({_BOUND}) WHERE topic_id = ? ORDER BY created_at, chat_id", (topic_id,)
            ).fetchall()
        return [str(row[0]) for row in rows]

    def delete(self, topic_id: str) -> None:
        """Searches, findings and dossier go. Materials and the traces of removed papers stay."""
        with self.db.write() as connection:
            live = self._live(connection, topic_id)
            if connection.execute(f"SELECT 1 FROM ({_BOUND}) WHERE topic_id = ?", (live,)).fetchone():
                raise TopicConflict("Delete the conversation of this topic first.")
            shells = [row[0] for row in connection.execute(
                "SELECT chat_id FROM explore_topics WHERE (id = ? OR merged_into = ?)"
                " AND chat_id IS NOT NULL", (live, live))]
            connection.execute("DELETE FROM explore_jobs WHERE id IN"
                               " (SELECT id FROM explore_runs WHERE topic_id = ?)", (live,))
            connection.execute("DELETE FROM explore_topics WHERE id = ?", (live,))
            # Conversations that were opened and never used.
            connection.executemany("DELETE FROM chat_threads WHERE id = ?", [(chat,) for chat in shells])

    # -- papers ----------------------------------------------------------------------------------------

    def hold_waiting(self, run_id: str) -> set[str]:
        """Keep unseen findings out of portions until their fit has been checked again."""
        with self.db.write() as connection:
            rows = connection.execute(
                "UPDATE explore_findings SET details_json = json_set(details_json, '$.waits', 'recheck')"
                " WHERE run_id = ? AND label != 'covered'"
                " AND json_extract(details_json, '$.waits') IN (1, 'recheck') RETURNING id", (run_id,)
            ).fetchall()
        return {row[0] for row in rows}

    def requeue(self, findings: Sequence[tuple[float | None, str, str]]) -> None:
        """A new fit changes the order and its explanation, never the wiki comparison."""
        with self.db.write() as connection:
            connection.executemany(
                "UPDATE explore_findings SET details_json = json_set(details_json,"
                " '$.waits', json('true'), '$.relevance', ?), reason = ?"
                " WHERE id = ? AND json_extract(details_json, '$.waits') = 'recheck'", findings)

    def papers(self, topic_id: str) -> list[FindingRow]:
        """One row for a paper, the newest, in the order "For you"."""
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT * FROM explore_findings WHERE rowid IN (SELECT max(f.rowid) FROM explore_findings f"
                f" JOIN explore_runs r ON r.id = f.run_id WHERE r.topic_id = ? AND {_SHOWN}"
                f" GROUP BY f.work_id) ORDER BY {_FOR_YOU} created_at DESC, rowid DESC", (topic_id,)
            ).fetchall()
        return [_finding(row) for row in rows]

    def everywhere(self) -> list[tuple[FindingRow, str]]:
        """The newest finding of every paper of every topic, with that topic."""
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT f.*, r.topic_id FROM explore_findings f JOIN explore_runs r ON r.id = f.run_id"
                " WHERE f.rowid IN (SELECT max(f.rowid) FROM explore_findings f"
                f" JOIN explore_runs r ON r.id = f.run_id WHERE r.topic_id IS NOT NULL AND {_SHOWN}"
                " GROUP BY f.work_id) ORDER BY f.rowid DESC").fetchall()
        return [(_finding(row), row["topic_id"]) for row in rows]

    def paper(self, work_id: str) -> tuple[FindingRow, str | None] | None:
        """The newest finding of a paper in any topic, with that topic."""
        with self.db.read() as connection:
            row = connection.execute(
                "SELECT f.*, r.topic_id FROM explore_findings f JOIN explore_runs r ON r.id = f.run_id"
                " WHERE f.work_id = ? AND r.topic_id IS NOT NULL ORDER BY f.rowid DESC LIMIT 1", (work_id,)
            ).fetchone()
        return None if row is None else (_finding(row), row["topic_id"])

    def aside(self, topic_id: str) -> list[KbAsidePaper]:
        """Traces of the papers that were set aside in the topic, the newest first."""
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT f.work_id, f.dismissed_at, f.reason, f.paper_json FROM explore_work_states f"
                " WHERE f.topic_id = ? AND f.dismissed_at IS NOT NULL AND f.paper_json IS NOT NULL"
                f" AND NOT {_ADDED} ORDER BY f.dismissed_at DESC, f.rowid DESC", (topic_id,)).fetchall()
        return [_aside(row) for row in rows]

    # -- the dossier -----------------------------------------------------------------------------------

    def notes(self, topic_id: str) -> list[KbTopicNote]:
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT * FROM explore_notes WHERE topic_id = ? AND ended_at IS NULL"
                " ORDER BY created_at, rowid", (topic_id,)).fetchall()
        return [_note(row).note for row in rows]

    def note(self, topic_id: str, note_id: str) -> NoteRow:
        with self.db.read() as connection:
            return self._one(connection, topic_id, note_id)

    def _one(self, connection: sqlite3.Connection, topic_id: str, note_id: str) -> NoteRow:
        row = connection.execute("SELECT * FROM explore_notes WHERE id = ? AND topic_id = ?",
                                 (note_id, topic_id)).fetchone()
        if row is None:
            raise NotFound("This line of the dossier wasn't found.")
        return _note(row)

    def add_note(self, topic_id: str, *, kind: str, text: str, papers: Sequence[KbTopicPaperRef],
                 author: str, replaces: str | None = None, canvas: KbCanvasBlock | None = None
                 ) -> KbTopicNote:
        """A new line, or a new version of one: the version before is ended, never rewritten."""
        note_id, now = new_id("note"), utc_now_ms()
        with self.db.write() as connection:
            live = self._live(connection, topic_id)
            if replaces is not None:
                if self._one(connection, live, replaces).ended:
                    raise TopicConflict("This line has changed since; read the dossier again.")
                connection.execute("UPDATE explore_notes SET ended_at = ? WHERE id = ?", (now, replaces))
            lines = connection.execute(
                "SELECT count(*) FROM explore_notes WHERE topic_id = ? AND ended_at IS NULL", (live,)
            ).fetchone()[0]
            if lines >= MAX_NOTES:
                raise TopicConflict(f"The dossier has {MAX_NOTES} lines. Merge or remove some first.")
            connection.execute(
                "INSERT INTO explore_notes(id, topic_id, kind, text, papers_json, author, replaces,"
                " created_at, block_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (note_id, live, kind, text,
                 json.dumps([paper.model_dump() for paper in papers], ensure_ascii=False),
                 author, replaces, now, canvas.model_dump_json(by_alias=True) if canvas else None))
            self._touch(connection, live, now)
            return self._one(connection, live, note_id).note

    def end_note(self, topic_id: str, note_id: str) -> None:
        now = utc_now_ms()
        with self.db.write() as connection:
            live = self._live(connection, topic_id)
            self._one(connection, live, note_id)
            connection.execute("UPDATE explore_notes SET ended_at = coalesce(ended_at, ?) WHERE id = ?",
                               (now, note_id))
            self._touch(connection, live, now)

    def restore_note(self, topic_id: str, note_id: str) -> KbTopicNote:
        """Bring one version back. Whatever version of the same line stands now is ended."""
        now = utc_now_ms()
        with self.db.write() as connection:
            live = self._live(connection, topic_id)
            self._one(connection, live, note_id)
            connection.execute(
                "WITH RECURSIVE versions(id) AS (SELECT :note UNION"
                " SELECT n.replaces FROM explore_notes n JOIN versions v ON n.id = v.id"
                " WHERE n.replaces IS NOT NULL UNION"
                " SELECT n.id FROM explore_notes n JOIN versions v ON n.replaces = v.id)"
                " UPDATE explore_notes SET ended_at = CASE WHEN id = :note THEN NULL"
                " ELSE coalesce(ended_at, :now) END WHERE id IN (SELECT id FROM versions)",
                {"note": note_id, "now": now})
            self._touch(connection, live, now)
            return self._one(connection, live, note_id).note

    @staticmethod
    def _touch(connection: sqlite3.Connection, topic_id: str, now: str) -> None:
        connection.execute("UPDATE explore_topics SET updated_at = ? WHERE id = ?", (now, topic_id))

    # -- the conversation ------------------------------------------------------------------------------

    def set_chat(self, connection: sqlite3.Connection, topic_id: str, chat_id: str) -> None:
        connection.execute("UPDATE explore_topics SET chat_id = ? WHERE id = ?", (chat_id, topic_id))


def paper_ref(work: Mapping[str, Any], read_url: str | None = None) -> KbTopicPaperRef:
    doi = work.get("doi")
    url = read_url or (f"https://doi.org/{str(doi).removeprefix('https://doi.org/')}" if doi else None)
    return KbTopicPaperRef(work_id=str(work["id"]), title=str(work.get("title") or "Untitled"), url=url)
