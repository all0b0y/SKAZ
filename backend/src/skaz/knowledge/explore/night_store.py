"""Rows of the nights of dossiers: whose turn it is, what a night did, and taking it back."""
from __future__ import annotations

import json
import sqlite3
from datetime import UTC, datetime, timedelta

from ..api.schemas_topics import KbTopicNight, KbTopicNightChange
from ..errors import NotFound
from ..ids import new_id
from ..store.database import KnowledgeDatabase
from .nights import Night, Tidying, decide
from .topic_rules import live_topic
from .topic_store import TopicConflict, _note

#: Between two nights of one dossier.
NIGHT_AFTER = timedelta(hours=20)
#: How long the dossier says what a night did.
SHOWN = timedelta(days=7)
#: What a night looks at: not the answers and drawings the user has saved.
_LINES = "n.ended_at IS NULL AND n.kind <> 'saved' AND n.block_json IS NULL"


def _stamp(when: datetime) -> str:
    return when.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _marks(ids: list[str]) -> str:
    return ",".join("?" * len(ids))


class NightStore:
    def __init__(self, db: KnowledgeDatabase) -> None:
        self.db = db

    def due(self, now: datetime) -> Night | None:
        """A dossier with a line that no night has seen, the one that waits longest."""
        with self.db.read() as connection:
            topic = connection.execute(
                "SELECT t.id, t.title, t.ask FROM explore_topics t LEFT JOIN explore_nights last"
                " ON last.rowid = (SELECT max(rowid) FROM explore_nights WHERE topic_id = t.id)"
                " WHERE t.archived_at IS NULL AND t.merged_into IS NULL"
                " AND (last.at IS NULL OR last.at <= ?)"
                f" AND (SELECT count(*) FROM explore_notes n WHERE n.topic_id = t.id AND {_LINES}) > 1"
                f" AND EXISTS (SELECT 1 FROM explore_notes n WHERE n.topic_id = t.id AND {_LINES}"
                "   AND n.author <> 'user')"
                f" AND EXISTS (SELECT 1 FROM explore_notes n WHERE n.topic_id = t.id AND {_LINES}"
                "   AND NOT EXISTS (SELECT 1 FROM json_each(coalesce(last.seen_json, '[]')) seen"
                "                   WHERE seen.value = n.id))"
                " ORDER BY last.at, t.rowid LIMIT 1", (_stamp(now - NIGHT_AFTER),)).fetchone()
            if topic is None:
                return None
            rows = connection.execute(
                f"SELECT * FROM explore_notes n WHERE n.topic_id = ? AND {_LINES} ORDER BY created_at, rowid",
                (topic["id"],)).fetchall()
        return Night(topic["id"], topic["title"], topic["ask"], tuple(_note(row).note for row in rows))

    def write(self, night: Night, given: Tidying, now: datetime) -> None:
        """Carry out what holds. The topic does not move up in the lists: the user did nothing in it."""
        with self.db.write() as connection:
            if live_topic(connection, night.topic_id) != night.topic_id:
                return  # deleted or merged while the model was reading
            rows = connection.execute(
                f"SELECT * FROM explore_notes n WHERE n.topic_id = ? AND {_LINES}", (night.topic_id,)
            ).fetchall()
            live = {row["id"]: _note(row).note for row in rows}
            settled = {one[key] for row in connection.execute(
                "SELECT changes_json FROM explore_nights WHERE topic_id = ? AND undone_at IS NOT NULL",
                (night.topic_id,)) for one in json.loads(row[0]) for key in ("line", "by")}
            tidied = decide(night, live, settled, given)
            stamp = _stamp(now)
            made: dict[str, str] = {}
            for line_id, papers in tidied.papers.items():
                made[line_id] = new_id("note")
                # The new version keeps the place of the line, so it keeps its time too.
                connection.execute(
                    "INSERT INTO explore_notes(id, topic_id, kind, text, papers_json, author, replaces,"
                    " created_at) SELECT ?, topic_id, kind, text, ?, 'night', id, created_at"
                    " FROM explore_notes WHERE id = ?",
                    (made[line_id],
                     json.dumps([paper.model_dump() for paper in papers], ensure_ascii=False), line_id))
            gone = [change.line for change in tidied.changes] + list(made)
            connection.execute(f"UPDATE explore_notes SET ended_at = ? WHERE id IN ({_marks(gone)})",
                               (stamp, *gone))
            changes = [{"did": one.did, "line": one.line, "by": one.by, "made": made.get(one.by)}
                       for one in tidied.changes]
            seen = [line.id for line in night.lines] + list(made.values())
            connection.execute(
                "INSERT INTO explore_nights(id, topic_id, at, seen_json, changes_json)"
                " VALUES (?, ?, ?, ?, ?)",
                (new_id("night"), night.topic_id, stamp, json.dumps(seen), json.dumps(changes)))

    def shown(self, topic_id: str, now: datetime) -> list[KbTopicNight]:
        """Nights of the last days that changed something, the newest first."""
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT id, at, changes_json FROM explore_nights WHERE topic_id = ? AND undone_at IS NULL"
                " AND changes_json <> '[]' AND at > ? ORDER BY rowid DESC",
                (topic_id, _stamp(now - SHOWN))).fetchall()
            return [KbTopicNight(id=row["id"], at=row["at"], changes=[
                KbTopicNightChange(did=one["did"], text=self._text(connection, one["line"]),
                                   by=self._text(connection, one["by"]))
                for one in json.loads(row["changes_json"])]) for row in rows]

    @staticmethod
    def _text(connection: sqlite3.Connection, note_id: str) -> str:
        row = connection.execute("SELECT text FROM explore_notes WHERE id = ?", (note_id,)).fetchone()
        return str(row[0])

    def undo(self, topic_id: str, night_id: str, now: datetime) -> None:
        """Every line comes back as it was. One that was corrected after the night stays corrected."""
        stamp = _stamp(now)
        with self.db.write() as connection:
            live = live_topic(connection, topic_id)
            row = connection.execute("SELECT rowid, * FROM explore_nights WHERE id = ? AND topic_id = ?",
                                     (night_id, live)).fetchone()
            if row is None:
                raise NotFound("This night wasn't found.")
            if row["undone_at"] is not None:
                raise TopicConflict("These changes are undone already.")
            changes = json.loads(row["changes_json"])
            back = {one["line"] for one in changes}
            for line_id, made in {one["by"]: one["made"] for one in changes if one["made"]}.items():
                if connection.execute("UPDATE explore_notes SET ended_at = ?"
                                      " WHERE id = ? AND ended_at IS NULL", (stamp, made)).rowcount:
                    back.add(line_id)
            lines = sorted(back)
            connection.execute(
                f"UPDATE explore_notes SET ended_at = NULL WHERE id IN ({_marks(lines)})", lines)
            connection.execute("UPDATE explore_nights SET undone_at = ? WHERE id = ?", (stamp, night_id))
            # They are known already: no other night because of them.
            last = connection.execute("SELECT id, seen_json FROM explore_nights WHERE topic_id = ?"
                                      " ORDER BY rowid DESC LIMIT 1", (live,)).fetchone()
            connection.execute("UPDATE explore_nights SET seen_json = ? WHERE id = ?",
                               (json.dumps(sorted({*json.loads(last["seen_json"]), *lines})), last["id"]))
