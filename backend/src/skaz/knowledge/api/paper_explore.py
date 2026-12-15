"""Read one page of Explore searches without loading full funnel snapshots."""
from __future__ import annotations

from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Query
from pydantic import BaseModel

from ..explore.store import _ORIGIN_KIND
from ..service import KnowledgeService
from .deps import KbDep, kb_call
from .schemas_explore_common import KbEntityId, KbExploreJobState, KbStopReason

router = APIRouter(prefix="/kb/paper/explore", include_in_schema=False, tags=["paper"])


class Search(BaseModel):
    id: str
    query: str
    state: KbExploreJobState
    checkpoint_id: str | None
    checkpoint_revision: int | None


class ChatSearch(Search):
    chat_id: str
    chat_title: str | None
    search_id: str | None  # Older chat runs predate the link to an individual search.
    created_at: datetime
    found: int
    stop_reason: KbStopReason | None


class Recent(BaseModel):
    items: list[ChatSearch | Search]
    next_id: str | None


def _recent(
    kb: KnowledgeService, limit: int, after_id: str | None,
    chat_id: str | None, run_id: str | None, chat_only: bool, pending_only: bool,
) -> Recent:
    where = ""
    params: list[str] = []
    if pending_only:
        where += " AND j.state = 'paused'"
    if pending_only or chat_only or chat_id is not None:
        where += f" AND ({_ORIGIN_KIND}) = 'chat'"
    elif run_id is None:
        where += f" AND ({_ORIGIN_KIND}) = 'search'"
    if chat_id is not None:
        where += " AND json_extract(r.request_json, '$.origin.chat_id') = ?"
        params.append(chat_id)
    if run_id is not None:
        where += " AND r.id = ?"
        params.append(run_id)
    if after_id:
        where += (
            " AND (j.created_at, r.rowid) < (SELECT job.created_at, run.rowid FROM explore_runs run"
            " JOIN explore_jobs job ON job.id = run.id WHERE run.id = ?)"
        )
        params.append(after_id)
    # Count only this page's chat candidates. Like ExploreFunnel._candidates, exclude
    # collector checkpoints (ids starting with @) and never read the article JSON.
    # Legacy runs may have only saved findings and no collector records.
    with kb.db.read() as conn:
        rows = conn.execute(
            "WITH recent AS ("
            " SELECT j.id, j.state, j.stop_reason, j.created_at, r.rowid AS position,"
            " json_extract(r.request_json, '$.query') AS query,"
            " json_extract(r.request_json, '$.origin.chat_id') AS chat_id,"
            " json_extract(r.request_json, '$.origin.search_id') AS search_id"
            " FROM explore_runs r JOIN explore_jobs j ON j.id = r.id"
            " WHERE j.owner = 'explore' AND length(trim(json_extract(r.request_json, '$.query'))) > 0"
            f" {where} ORDER BY j.created_at DESC, r.rowid DESC LIMIT ?)"
            " SELECT recent.*, c.title AS chat_title, cp.id AS checkpoint_id,"
            " cp.revision AS checkpoint_revision,"
            " CASE WHEN recent.chat_id IS NOT NULL THEN coalesce("
            " nullif((SELECT count(*) FROM explore_completed_work"
            " WHERE job_id = recent.id AND stage = 'collect' AND candidate_id NOT LIKE '@%'), 0),"
            " (SELECT count(*) FROM explore_findings WHERE run_id = recent.id)) END AS found"
            " FROM recent LEFT JOIN chat_threads c ON c.id = recent.chat_id"
            " LEFT JOIN explore_checkpoints cp ON cp.id = (SELECT id FROM explore_checkpoints"
            " WHERE recent.state = 'paused' AND job_id = recent.id ORDER BY revision DESC LIMIT 1)"
            " ORDER BY recent.created_at DESC, recent.position DESC",
            (*params, limit + 1),
        ).fetchall()
    return Recent(
        items=[(ChatSearch if row["chat_id"] else Search).model_validate(dict(row)) for row in rows[:limit]],
        next_id=rows[limit - 1]["id"] if len(rows) > limit else None,
    )


@router.get("/searches")
async def searches(
    kb: KbDep,
    limit: Annotated[int, Query(ge=1, le=100)] = 36,
    after_id: str | None = None,
    chat_id: KbEntityId | None = None,
    run_id: KbEntityId | None = None,
    chat_only: bool = False,
    pending_only: bool = False,
) -> Recent:
    return await kb_call(_recent, kb, limit, after_id, chat_id, run_id, chat_only, pending_only)
