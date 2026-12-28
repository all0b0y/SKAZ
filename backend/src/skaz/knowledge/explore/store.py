"""B2's own tables: ``explore_runs``, ``explore_findings``, ``explore_readings``. Blocking repository."""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from itertools import starmap
from typing import Any

from ..api.schemas_explore import KbFindingOrigin
from ..api.schemas_explore_common import KbPublicationDate
from ..errors import NotFound
from ..ids import new_id, utc_now_ms
from ..science.ids import paper_trace, work_keys
from ..store.database import KnowledgeDatabase
from .topic_rules import drop_if_empty, follow_run_name, live_topic, place_run

_ORIGIN_KIND = """
    CASE WHEN j.owner = 'weekly' THEN 'library'
         ELSE coalesce(json_extract(r.request_json, '$.origin.kind'), 'search') END
"""

#: A finding on the screen: there is something to read and it does not wait for "Next papers".
READABLE = ("coalesce(json_extract(f.details_json, '$.no_text'), 0) = 0"
            " AND coalesce(json_extract(f.details_json, '$.waits'), 0) = 0")
# "For you": how closely a paper answers the request, then what it adds to the wiki, then whether it is like
# what the user kept, then its weight (``order``) and its place in the answers of the catalogues. A search
# that kept no fit counts as "related". Order *before* taking the page, keeping the existing chronological
# tie-breakers.
# Check the local catalogue too. A saved finding may predate the retraction. This must be
# ordered in SQL, before LIMIT, in all the views that use the same portion order.
_RETRACTED = "json_extract(metadata_json, '$.is_retracted') = 1"
_FOR_YOU = f"""
    (coalesce(json_extract(details_json, '$.work.is_retracted'), 0) OR
     EXISTS (SELECT 1 FROM science_works WHERE id = work_id AND {_RETRACTED})) ASC,
    coalesce(json_extract(details_json, '$.relevance'), 0.5) DESC,
    CASE label WHEN 'new' THEN 0 WHEN 'contradicts' THEN 1 WHEN 'branch' THEN 1
               WHEN 'extends' THEN 2 ELSE 3 END,
    (SELECT count(*) FROM json_each(theses_json) WHERE json_extract(value, '$.label') = 'new') DESC,
    coalesce(json_extract(details_json, '$.taste'), 0) DESC,
    coalesce(json_extract(details_json, '$.weight'), 0) DESC,
    coalesce(json_extract(details_json, '$.rank'), 0) DESC,
"""


def _marks(values: Sequence[str]) -> str:
    """``?`` placeholders for an ``IN`` list; an empty scope matches nothing."""
    return ",".join("?" for _ in values) or "NULL"


def _paper(work_id: str, saved: str | None) -> dict[str, Any]:
    """A work as ``work_keys`` reads it; one dismissed before schema v4 may have left only its id."""
    return {**(json.loads(saved) if saved else {}), "id": work_id}


@dataclass(frozen=True)
class RunRow:
    id: str
    area_id: str | None
    task_id: str | None
    request: Mapping[str, Any]
    topic_id: str | None = None


def _run(row: sqlite3.Row, request: Mapping[str, Any] | None = None) -> RunRow:
    return RunRow(row["id"], row["area_id"], row["task_id"], request or json.loads(row["request_json"]),
                  row["topic_id"])


@dataclass(frozen=True)
class FindingRow:
    id: str
    run_id: str
    task_id: str | None
    area_id: str | None
    work_id: str
    channel: str
    label: str
    reason: str
    theses: list[dict[str, Any]]
    details: dict[str, Any]
    material_id: str | None
    created_at: str


@dataclass(frozen=True)
class ReadingRow:
    id: str
    finding_id: str
    chat_id: str
    mode: str
    text_kind: str
    material_id: str | None
    started_at: str


def _finding(row: sqlite3.Row) -> FindingRow:
    return FindingRow(
        id=row["id"],
        run_id=row["run_id"],
        task_id=row["task_id"],
        area_id=row["area_id"],
        work_id=row["work_id"],
        channel=row["channel"],
        label=row["label"],
        reason=row["reason"],
        theses=json.loads(row["theses_json"]),
        details=json.loads(row["details_json"]),
        material_id=row["material_id"],
        created_at=row["created_at"],
    )


class ExploreStore:
    def __init__(self, db: KnowledgeDatabase) -> None:
        self.db = db

    # -- runs ---------------------------------------------------------------------------------------

    def wiki_scope(self, page_id: str) -> tuple[str, int] | None:
        with self.db.read() as db:
            row = db.execute(
                "SELECT p.kind, count(s.material_id) FROM pages p"
                " LEFT JOIN page_sources s ON p.id = s.page_id WHERE p.id = ? GROUP BY p.id",
                (page_id,),
            ).fetchone()
        return (row[0], row[1]) if row else None

    def origins(self, run_ids: Sequence[str]) -> dict[str, KbFindingOrigin]:
        """The reason belongs to the run, but titles follow renames and disappear on deletion."""
        if not run_ids:
            return {}
        with self.db.read() as db:
            rows = db.execute(
                f"SELECT r.id, {_ORIGIN_KIND} AS kind, json_extract(r.request_json, '$.origin') AS origin,"
                " c.title AS chat_title, p.title AS page_title FROM explore_runs r"
                " JOIN explore_jobs j ON j.id = r.id"
                " LEFT JOIN chat_threads c ON c.id = json_extract(r.request_json, '$.origin.chat_id')"
                " LEFT JOIN pages p ON p.id = json_extract(r.request_json, '$.origin.page_id')"
                f" WHERE r.id IN ({_marks(run_ids)})",
                tuple(run_ids),
            ).fetchall()
        result: dict[str, KbFindingOrigin] = {}
        for row in rows:
            origin = json.loads(row["origin"] or "{}")
            kind = row["kind"]
            if kind == "wiki_gap":
                title = row["page_title"]
                reason = "only one source" if origin["gap"] == "one_source" else "no sources"
                value = KbFindingOrigin(
                    kind="wiki_gap", page_id=origin["page_id"], page_title=title,
                    note=f"«{title}» has {reason}" if title else None,
                )
            elif kind == "chat":
                value = KbFindingOrigin(kind="chat", chat_id=origin["chat_id"], chat_title=row["chat_title"])
            else:
                value = KbFindingOrigin(kind=kind)
            result[row["id"]] = value
        return result

    def create_run(
        self, job_id: str, *, area_id: str | None, task_id: str | None, request: Mapping[str, Any],
        topic_id: str | None = None,
    ) -> None:
        """Saved together with its topic: the given one, or the one ``topic_rules`` finds or opens."""
        with self.db.write() as connection:
            connection.execute(
                "INSERT INTO explore_runs(id, area_id, task_id, request_json) VALUES (?, ?, ?, ?)",
                (job_id, area_id, task_id, json.dumps(dict(request), ensure_ascii=False)),
            )
            place_run(connection, job_id, topic_id)

    def has_topic(self, topic_id: str) -> bool:
        with self.db.read() as connection:
            return live_topic(connection, topic_id) is not None

    def topic_title(self, topic_id: str) -> str:
        with self.db.read() as connection:
            row = connection.execute(
                "SELECT title FROM explore_topics WHERE id = ?", (live_topic(connection, topic_id),)
            ).fetchone()
        return str(row[0]) if row else ""

    def delete_run(self, run_id: str) -> None:
        """The search, its findings, and its topic when nothing else is left in it."""
        with self.db.write() as connection:
            row = connection.execute("SELECT topic_id FROM explore_runs WHERE id = ?", (run_id,)).fetchone()
            connection.execute("DELETE FROM explore_jobs WHERE id = ?", (run_id,))
            if row is not None and row[0] is not None:
                drop_if_empty(connection, row[0])

    def run(self, run_id: str) -> RunRow | None:
        with self.db.read() as connection:
            row = connection.execute("SELECT * FROM explore_runs WHERE id = ?", (run_id,)).fetchone()
        if row is None:
            return None
        return _run(row)

    def update_run_request(self, run_id: str, changes: Mapping[str, Any]) -> RunRow | None:
        with self.db.write() as connection:
            row = connection.execute("SELECT * FROM explore_runs WHERE id = ?", (run_id,)).fetchone()
            if row is None:
                return None
            request = {**json.loads(row["request_json"]), **changes}
            connection.execute(
                "UPDATE explore_runs SET request_json = ? WHERE id = ?",
                (json.dumps(request, ensure_ascii=False), run_id),
            )
        return _run(row, request)

    def topic_requests(self, topic_id: str, *, but: str) -> list[dict[str, Any]]:
        """What the other searches of this topic asked for, the newest first."""
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT request_json FROM explore_runs WHERE topic_id = ? AND id != ? ORDER BY rowid DESC"
                " LIMIT 20", (topic_id, but)).fetchall()
        return [json.loads(row[0]) for row in rows]

    def topic_choices(self, topic_id: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """Papers of the topic that the user added to Materials, and those they put aside. Newest first."""
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT json_extract(f.details_json, '$.work') AS work, max(s.dismissed_at IS NOT NULL)"
                " AS set_aside, max(EXISTS (SELECT 1 FROM explore_findings a JOIN materials m"
                "   ON m.id = a.material_id WHERE a.work_id = f.work_id)) AS kept"
                " FROM explore_findings f JOIN explore_runs r ON r.id = f.run_id"
                " LEFT JOIN explore_work_states s ON s.work_id = f.work_id WHERE r.topic_id = ?"
                " GROUP BY f.work_id HAVING kept OR set_aside ORDER BY max(f.rowid) DESC LIMIT 60",
                (topic_id,)).fetchall()
        kept = [json.loads(row["work"]) for row in rows if row["kept"]]
        return kept, [json.loads(row["work"]) for row in rows if not row["kept"]]

    def runs(self, run_ids: Sequence[str]) -> dict[str, RunRow]:
        if not run_ids:
            return {}
        marks = ",".join("?" for _ in run_ids)
        with self.db.read() as connection:
            rows = connection.execute(
                f"SELECT * FROM explore_runs WHERE id IN ({marks})", tuple(run_ids)
            ).fetchall()
        return {row["id"]: _run(row) for row in rows}

    def task_runs(self, task_ids: Sequence[str]) -> dict[str, str]:
        """task id → its newest run id (the job whose state the group heading shows)."""
        if not task_ids:
            return {}
        marks = ",".join("?" for _ in task_ids)
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT r.task_id AS task_id, r.id AS id FROM explore_runs r"
                " JOIN explore_jobs j ON j.id = r.id"
                f" WHERE r.task_id IN ({marks}) ORDER BY j.created_at",
                tuple(task_ids),
            ).fetchall()
        return {row["task_id"]: row["id"] for row in rows}

    def latest_checked(self, *, area_ids: Sequence[str] | None, task_id: str | None) -> str | None:
        """When the newest finished run of this scope (any of ``area_ids``) finished."""
        sql = (
            "SELECT max(j.updated_at) FROM explore_runs r JOIN explore_jobs j ON j.id = r.id"
            " WHERE j.state = 'done'"
        )
        params: list[str] = []
        if area_ids is not None:
            sql += f" AND r.area_id IN ({_marks(area_ids)})"
            params.extend(area_ids)
        if task_id is not None:
            sql += " AND r.task_id = ?"
            params.append(task_id)
        with self.db.read() as connection:
            row = connection.execute(sql, params).fetchone()
        return None if row is None or row[0] is None else str(row[0])

    def overrides(self, run_id: str) -> dict[str, dict[str, Any]]:
        """User fits decisions are separate from immutable model/rule results (no schema change)."""
        with self.db.read() as db:
            rows = db.execute(
                "SELECT candidate_id,result_json FROM explore_completed_work"
                " WHERE job_id=? AND stage='fit_override'",
                (run_id,),
            ).fetchall()
        return {str(row[0]): json.loads(row[1]) for row in rows}

    def mark_fits(self, run_id: str, candidate_id: str, area_id: str | None) -> None:
        with self.db.write() as db:
            db.execute(
                "INSERT INTO explore_completed_work"
                " (job_id,candidate_id,stage,result_json,completed_at) VALUES (?,?,'fit_override',?,?)"
                " ON CONFLICT(job_id,candidate_id,stage) DO UPDATE SET completed_at=excluded.completed_at",
                (
                    run_id,
                    candidate_id,
                    json.dumps(
                        {"on_topic": True, "area_id": area_id, "reason": "user_override", "overridden": True}
                    ),
                    utc_now_ms(),
                ),
            )

    def collected_source(self, candidate_id: str, exclude_run: str | None = None) -> dict[str, Any] | None:
        """A Check novelty click carries the source plan and explicit override, never unrelated verdicts."""
        with self.db.read() as db:
            row = db.execute(
                "SELECT w.result_json,r.request_json,o.result_json AS override_json,j.owner"
                " FROM explore_completed_work w JOIN explore_runs r ON r.id=w.job_id"
                " JOIN explore_jobs j ON j.id=r.id"
                " LEFT JOIN explore_completed_work o ON o.job_id=w.job_id AND o.candidate_id=w.candidate_id"
                " AND o.stage='fit_override' WHERE w.candidate_id=? AND w.stage='collect'"
                " AND w.job_id IS NOT ?"
                " ORDER BY coalesce(o.completed_at,w.completed_at) DESC,w.rowid DESC LIMIT 1",
                (candidate_id, exclude_run),
            ).fetchone()
        if row is None:
            return None
        return {
            "owner": row["owner"],
            "collected": json.loads(row["result_json"]),
            "plan": json.loads(row["request_json"]).get("plan") or [],
            "override": json.loads(row["override_json"]) if row["override_json"] else None,
        }

    # -- findings -----------------------------------------------------------------------------------

    def add_finding(
        self,
        *,
        run_id: str,
        task_id: str | None,
        area_id: str | None,
        work_id: str,
        channel: str,
        label: str,
        reason: str,
        theses: Sequence[Mapping[str, Any]],
        details: Mapping[str, Any],
    ) -> str:
        """One finding per work and run; a second add of the same work returns the first one."""
        finding_id = new_id("finding")
        created_at = utc_now_ms()
        with self.db.write() as connection:
            # The search has already consulted the catalogue. Keep that result, even if
            # undated, unless another search recorded an explicit user correction.
            work = details.get("work")
            if work and work.get("publication"):
                saved = connection.execute(
                    "SELECT json_extract(details_json,'$.work.publication') FROM explore_findings"
                    " WHERE work_id=? AND json_extract(details_json,'$.work.publication.origin')='user'"
                    " LIMIT 1",
                    (work_id,),
                ).fetchone()
                publication = json.loads(saved[0]) if saved else dict(work["publication"])
                publication["checked_at"] = publication.get("checked_at") or created_at
                details = {**details, "work": {**work, "publication": publication}}
            connection.execute(
                "INSERT OR IGNORE INTO explore_findings(id, run_id, task_id, area_id, work_id, channel,"
                " label,"
                " reason, theses_json, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    finding_id,
                    run_id,
                    task_id,
                    area_id,
                    work_id,
                    channel,
                    label,
                    reason,
                    json.dumps(list(theses), ensure_ascii=False),
                    json.dumps(dict(details), ensure_ascii=False),
                    created_at,
                ),
            )
            row = connection.execute(
                "SELECT id FROM explore_findings WHERE run_id = ? AND work_id = ?", (run_id, work_id)
            ).fetchone()
        return str(row[0])

    def finding(self, finding_id: str) -> FindingRow | None:
        with self.db.read() as connection:
            row = connection.execute("SELECT * FROM explore_findings WHERE id = ?", (finding_id,)).fetchone()
        return None if row is None else _finding(row)

    def retracted(self, work_ids: Sequence[str]) -> set[str]:
        if not work_ids:
            return set()
        with self.db.read() as connection:
            return {row[0] for row in connection.execute(
                f"SELECT id FROM science_works WHERE id IN ({_marks(work_ids)}) AND {_RETRACTED}",
                tuple(work_ids),
            )}

    def known_papers(self, *, task_id: str | None, topic_id: str | None = None) -> set[str]:
        """``work_keys`` of the papers a run must not offer: found earlier in the same scope (this task, or
        Explore itself), or dismissed anywhere. With ``topic_id`` a paper that waits in another topic, where
        nobody has seen it yet, may be offered."""
        with self.db.read() as connection:
            found = connection.execute(
                "SELECT f.work_id, json_extract(f.details_json, '$.work') FROM explore_findings f"
                " LEFT JOIN explore_runs r ON r.id = f.run_id WHERE f.task_id IS ?"
                " AND coalesce(json_extract(f.details_json, '$.no_text'), 0) = 0 AND (? IS NULL"
                " OR r.topic_id IS ? OR coalesce(json_extract(f.details_json, '$.waits'), 0) = 0)",
                (task_id, topic_id, topic_id),
            ).fetchall()
            dismissed = self._traces(connection, "dismissed_at IS NOT NULL")
        return set().union(*(work_keys(paper) for paper in [*starmap(_paper, found), *dismissed.values()]))

    def papers_elsewhere(self, topic_id: str) -> dict[str, str]:
        """``work_keys`` of the papers shown in other topics → the id they have there. A paper that this topic
        had already, or that the user put aside, is not among them."""
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT r.topic_id, f.work_id, json_extract(f.details_json, '$.work') AS work,"
                f" f.label != 'covered' AND {READABLE} AS shown"
                " FROM explore_findings f JOIN explore_runs r ON r.id = f.run_id WHERE r.topic_id IS NOT NULL"
                " AND coalesce(json_extract(f.details_json, '$.no_text'), 0) = 0"
                " ORDER BY f.rowid").fetchall()
            gone = self._traces(connection, "dismissed_at IS NOT NULL")
        skip = set().union(*(work_keys(paper) for paper in gone.values()))
        others: dict[str, str] = {}
        for row in rows:
            keys = work_keys(_paper(row["work_id"], row["work"]))
            if row["topic_id"] == topic_id:
                skip |= keys
            elif row["shown"]:
                others |= dict.fromkeys(keys, row["work_id"])
        return {key: work_id for key, work_id in others.items() if key not in skip}

    def places(self, work_ids: Sequence[str], *, but: str) -> dict[str, tuple[str, str, str]]:
        """work id → its title, and the id and title of the newest other topic that has it."""
        if not work_ids:
            return {}
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT f.work_id, json_extract(f.details_json, '$.work.title') AS title, t.id AS topic_id,"
                " t.title AS topic FROM explore_findings f JOIN explore_runs r ON r.id = f.run_id"
                " JOIN explore_topics t ON t.id = r.topic_id"
                f" WHERE f.work_id IN ({_marks(work_ids)}) AND t.id != ? ORDER BY f.rowid",
                (*work_ids, but)).fetchall()
        return {row["work_id"]: (row["title"] or "Untitled", row["topic_id"], row["topic"]) for row in rows}

    def run_findings(self, run_id: str, *, for_you: bool = False) -> list[FindingRow]:
        rank = _FOR_YOU if for_you else ""
        with self.db.read() as connection:
            rows = connection.execute(
                f"SELECT * FROM explore_findings WHERE run_id = ? ORDER BY {rank} created_at, rowid",
                (run_id,),
            ).fetchall()
        return [_finding(row) for row in rows]

    def in_order(self, finding_ids: Sequence[str]) -> list[FindingRow]:
        """Findings of different searches in the order "For you"."""
        with self.db.read() as connection:
            rows = connection.execute(
                f"SELECT * FROM explore_findings WHERE id IN ({_marks(finding_ids)})"
                f" ORDER BY {_FOR_YOU} created_at, rowid", tuple(finding_ids)).fetchall()
        return [_finding(row) for row in rows]

    def findings(
        self,
        *,
        area_ids: Sequence[str] | None,
        task_id: str | None,
        include_covered: bool,
        offset: int,
        limit: int,
        for_you: bool,
    ) -> tuple[list[FindingRow], bool, int, dict[str, int]]:
        """A page of findings, whether more follow, covered count and active totals by origin.

        ``area_ids`` is the whole scope of an area (itself and below, or what a custom area collects), the
        same set its tile counts (review R1-06)."""
        where, params = self._scope(area_ids, task_id)
        shown = (
            where
            + " AND coalesce(json_extract(details_json, '$.no_text'), 0) = 0"
            + " AND work_id NOT IN (SELECT work_id FROM explore_work_states WHERE dismissed_at IS NOT NULL)"
            + ("" if include_covered else " AND label != 'covered'")
        )
        rank = _FOR_YOU if for_you else ""
        with self.db.read() as connection:
            rows = connection.execute(
                f"SELECT * FROM explore_findings WHERE {shown} ORDER BY {rank} created_at DESC, rowid DESC"
                " LIMIT ? OFFSET ?",
                (*params, limit + 1, offset),
            ).fetchall()
            covered = connection.execute(
                f"SELECT count(*) FROM explore_findings WHERE {where} AND label = 'covered'", params
            ).fetchone()[0]
            counts = connection.execute(
                f"SELECT {_ORIGIN_KIND} AS kind, count(*) FROM"
                f" (SELECT * FROM explore_findings WHERE {shown}) f"
                " JOIN explore_runs r ON r.id=f.run_id JOIN explore_jobs j ON j.id=r.id"
                " LEFT JOIN explore_work_states s ON s.work_id=f.work_id"
                " WHERE s.dismissed_at IS NULL AND coalesce(json_extract(f.details_json,'$.importing'),0)=0"
                " AND f.work_id NOT IN (SELECT work_id FROM explore_findings WHERE material_id IS NOT NULL)"
                " GROUP BY kind",
                params,
            ).fetchall()
        origins = dict.fromkeys(("search", "wiki_gap", "chat", "library"), 0)
        origins.update({row[0]: row[1] for row in counts})
        origins["all"] = sum(origins.values())
        return [_finding(row) for row in rows[:limit]], len(rows) > limit, int(covered), origins

    def new_by_area(self) -> dict[str, int]:
        """Findings not yet in the library, per area (B4's "new findings" on a tile)."""
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT area_id, count(*) FROM explore_findings WHERE area_id IS NOT NULL"
                " AND label != 'covered' AND material_id IS NULL GROUP BY area_id"
            ).fetchall()
        return {str(row[0]): int(row[1]) for row in rows}

    def set_finding_publication(self, finding_id: str, publication: KbPublicationDate) -> bool:
        """Apply an edit across searches. After import, the material owns the date."""
        with self.db.write() as connection:
            row = connection.execute(
                "SELECT work_id FROM explore_findings WHERE id=?", (finding_id,)
            ).fetchone()
            if row is None:
                raise NotFound("This finding wasn't found.")
            if connection.execute(
                "SELECT 1 FROM explore_findings WHERE work_id=? AND material_id IS NOT NULL", (row[0],)
            ).fetchone():
                return False
            connection.execute(
                "UPDATE explore_findings SET details_json=json_set(details_json,'$.work.publication',"
                " json(?)) WHERE work_id=?",
                (publication.model_dump_json(), row[0]),
            )
            return True

    def set_material(self, finding_id: str, material_id: str) -> KbPublicationDate | None:
        """Return the latest date, including any correction made while downloading the paper."""
        with self.db.write() as connection:
            row = connection.execute(
                "UPDATE explore_findings SET material_id = ? WHERE id = ?"
                " RETURNING json_extract(details_json,'$.work.publication')", (material_id, finding_id)
            ).fetchone()
            return KbPublicationDate.model_validate_json(row[0]) if row and row[0] else None

    def update_details(self, finding_id: str, changes: Mapping[str, Any]) -> None:
        with self.db.write() as connection:
            row = connection.execute(
                "SELECT details_json FROM explore_findings WHERE id = ?", (finding_id,)
            ).fetchone()
            if row is None:
                return
            current = json.loads(row[0])
            details = {**current, **changes}
            if "work" in changes and current.get("work", {}).get("publication", {}).get("origin") == "user":
                # A delayed access check may hold an older work snapshot.
                details["work"] = {**changes["work"], "publication": current["work"]["publication"]}
            connection.execute(
                "UPDATE explore_findings SET details_json = ? WHERE id = ?",
                (json.dumps(details, ensure_ascii=False), finding_id),
            )

    # -- EX3: what the user did with a work, across searches ------------------------------------------

    def work_states(self, work_ids: Sequence[str]) -> dict[str, tuple[str | None, str | None]]:
        """work id → (seen_at, dismissed_at) for the works the user opened or dismissed."""
        if not work_ids:
            return {}
        with self.db.read() as connection:
            rows = connection.execute(
                f"SELECT work_id, seen_at, dismissed_at FROM explore_work_states WHERE work_id IN"
                f" ({_marks(work_ids)})",
                tuple(work_ids),
            ).fetchall()
        return {str(row[0]): (row[1], row[2]) for row in rows}

    def mark_seen(self, work_id: str) -> None:
        with self.db.write() as connection:
            connection.execute(
                "INSERT INTO explore_work_states(work_id, seen_at) VALUES (?, ?) ON CONFLICT(work_id)"
                " DO UPDATE SET seen_at = coalesce(seen_at, excluded.seen_at)",
                (work_id, utc_now_ms()),
            )

    def set_dismissed(self, work_id: str, dismissed: bool, *, topic_id: str | None = None, gist: str = "",
                      reason: str = "") -> None:
        """For the paper, not one listing of it: every id it was found under changes together. The topic, the
        gist and the reason stay with the id it was removed by: that is the trace the dossier shows."""
        now = utc_now_ms()
        with self.db.write() as connection:
            papers = self._same_paper(connection, work_id)
            papers[work_id] = {**papers[work_id], "gist": gist}
            connection.executemany(
                "INSERT INTO explore_work_states(work_id, seen_at, dismissed_at, paper_json)"
                " VALUES (?, ?, ?, ?) ON CONFLICT(work_id) DO UPDATE SET"
                " seen_at = coalesce(seen_at, excluded.seen_at),"
                " dismissed_at = excluded.dismissed_at, paper_json = excluded.paper_json",
                [
                    (wid, now, now if dismissed else None, json.dumps(trace, ensure_ascii=False))
                    for wid, trace in papers.items()
                ],
            )
            connection.execute(
                "UPDATE explore_work_states SET topic_id = ?, reason = ? WHERE work_id = ?",
                (topic_id, reason or None, work_id) if dismissed else (None, None, work_id))

    @staticmethod
    def _traces(connection: sqlite3.Connection, where: str) -> dict[str, dict[str, Any]]:
        rows = connection.execute(f"SELECT work_id, paper_json FROM explore_work_states WHERE {where}")
        return {str(row[0]): _paper(*row) for row in rows}

    def _same_paper(self, connection: sqlite3.Connection, work_id: str) -> dict[str, dict[str, Any]]:
        """``work_id`` and every other known id of that paper, also through a listing that ties two."""
        known = {work_id: _paper(work_id, None), **self._traces(connection, "paper_json IS NOT NULL")}
        for row in connection.execute(
            "SELECT work_id, json_extract(details_json, '$.work') FROM explore_findings GROUP BY work_id"
        ):
            known[str(row[0])] = paper_trace(_paper(*row))
        keys = {wid: work_keys(trace) for wid, trace in known.items()}
        same = {work_id: known[work_id]}
        shared = set(keys.pop(work_id))
        while tied := [wid for wid, own in keys.items() if not shared.isdisjoint(own)]:
            for wid in tied:
                same[wid] = known[wid]
                shared |= keys.pop(wid)
        return same

    def clear_stale_importing(self) -> None:
        with self.db.write() as connection:
            connection.execute(
                "UPDATE explore_findings "
                "SET details_json = json_set(details_json, '$.importing', json('false')) "
                "WHERE coalesce(json_extract(details_json, '$.importing'), 0) = 1",
            )

    def materials_of_works(self, work_ids: Sequence[str]) -> dict[str, str]:
        """work id → the material it became through any search (added once, «In materials» everywhere)."""
        if not work_ids:
            return {}
        with self.db.read() as connection:
            rows = connection.execute(
                f"SELECT work_id, material_id FROM explore_findings WHERE material_id IS NOT NULL"
                f" AND work_id IN ({_marks(work_ids)})",
                tuple(work_ids),
            ).fetchall()
        return {str(row[0]): str(row[1]) for row in rows}

    def explore_runs(self) -> list[RunRow]:
        """Every Explore search (not research tasks), newest first — the side list."""
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT r.* FROM explore_runs r JOIN explore_jobs j ON j.id = r.id"
                " WHERE j.owner IN ('explore','weekly') ORDER BY j.created_at DESC, r.rowid DESC"
            ).fetchall()
        return [_run(row) for row in rows]

    def unseen_counts(self, run_ids: Sequence[str]) -> dict[str, int]:
        """run id → its findings the user has not opened, dismissed or added (the «+N» of a search)."""
        if not run_ids:
            return {}
        with self.db.read() as connection:
            rows = connection.execute(
                f"SELECT f.run_id, count(*) FROM explore_findings f LEFT JOIN explore_work_states s"
                f" ON s.work_id = f.work_id WHERE f.run_id IN ({_marks(run_ids)}) AND f.label != 'covered'"
                " AND f.material_id IS NULL AND s.seen_at IS NULL AND s.dismissed_at IS NULL"
                f" AND {READABLE} GROUP BY f.run_id",
                tuple(run_ids),
            ).fetchall()
        return {str(row[0]): int(row[1]) for row in rows}

    def unseen_by_area(self) -> dict[str, int]:
        """area id → findings not opened, dismissed or added (the «+N» on a map tile)."""
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT f.area_id, count(DISTINCT f.work_id) FROM explore_findings f LEFT JOIN"
                " explore_work_states s ON s.work_id = f.work_id WHERE f.area_id IS NOT NULL"
                " AND f.task_id IS NULL AND f.label != 'covered' AND f.material_id IS NULL"
                " AND s.seen_at IS NULL AND s.dismissed_at IS NULL"
                " AND coalesce(json_extract(f.details_json, '$.no_text'), 0) = 0 GROUP BY f.area_id"
            ).fetchall()
        return {str(row[0]): int(row[1]) for row in rows}

    def rename_run(self, run_id: str, name: str, *, only_if: str | None = None) -> None:
        """``only_if``: the name it must still have, so a name the user gave meanwhile wins."""
        with self.db.write() as connection:
            row = connection.execute("SELECT title FROM explore_jobs WHERE id = ?", (run_id,)).fetchone()
            if row is None or (only_if is not None and row[0] != only_if):
                return
            connection.execute(
                "UPDATE explore_jobs SET title = ?, updated_at = ? WHERE id = ?", (name, utc_now_ms(), run_id)
            )
            follow_run_name(connection, run_id, row[0], name)

    @staticmethod
    def _scope(area_ids: Sequence[str] | None, task_id: str | None) -> tuple[str, list[str]]:
        where = "1 = 1"
        params: list[str] = []
        if area_ids is not None:
            where += f" AND area_id IN ({_marks(area_ids)})"
            params.extend(area_ids)
        if task_id is not None:
            where += " AND task_id = ?"
            params.append(task_id)
        return where, params

    # -- readings (Exploring) -----------------------------------------------------------------------

    def add_reading(
        self, *, finding_id: str, chat_id: str, mode: str, text_kind: str, material_id: str | None
    ) -> ReadingRow:
        reading_id = new_id("reading")
        now = utc_now_ms()
        with self.db.write() as connection:
            connection.execute(
                "INSERT INTO explore_readings(id, finding_id, chat_id, mode, text_kind, material_id,"
                " started_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?)",
                (reading_id, finding_id, chat_id, mode, text_kind, material_id, now),
            )
        return ReadingRow(reading_id, finding_id, chat_id, mode, text_kind, material_id, now)

    def readings(self, *, limit: int = 100) -> list[ReadingRow]:
        with self.db.read() as connection:
            rows = connection.execute(
                "SELECT * FROM explore_readings ORDER BY started_at DESC, rowid DESC LIMIT ?", (limit,)
            ).fetchall()
        return [
            ReadingRow(
                row["id"],
                row["finding_id"],
                row["chat_id"],
                row["mode"],
                row["text_kind"],
                row["material_id"],
                row["started_at"],
            )
            for row in rows
        ]
