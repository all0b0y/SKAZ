"""Explore sidebar. Read one page of search titles and status without calculating funnel counters."""
from __future__ import annotations

from typing import Annotated, Literal

from fastapi import APIRouter, Query
from pydantic import BaseModel

from ..explore.store import _ORIGIN_KIND
from ..service import KnowledgeService
from .deps import KbDep, kb_call

router = APIRouter(prefix="/kb/paper/explore", include_in_schema=False, tags=["paper"])


class Search(BaseModel):
    id: str
    query: str
    state: Literal["queued", "running", "paused", "done", "cancelled", "error"]
    checkpoint_id: str | None
    checkpoint_revision: int | None


class Recent(BaseModel):
    items: list[Search]
    next_id: str | None


def _recent(kb: KnowledgeService, limit: int, after_id: str | None) -> Recent:
    where = ""
    params: list[str] = []
    if after_id:
        where = (
            " AND (j.created_at, r.rowid) < (SELECT job.created_at, run.rowid FROM explore_runs run"
            " JOIN explore_jobs job ON job.id = run.id WHERE run.id = ?)"
        )
        params.append(after_id)
    with kb.db.read() as conn:
        rows = conn.execute(
            "SELECT j.id, j.state, json_extract(r.request_json, '$.query') AS query,"
            " cp.id AS checkpoint_id, cp.revision AS checkpoint_revision"
            " FROM explore_runs r JOIN explore_jobs j ON j.id = r.id"
            " LEFT JOIN explore_checkpoints cp ON cp.id = (SELECT id FROM explore_checkpoints"
            " WHERE j.state = 'paused' AND job_id = j.id ORDER BY revision DESC LIMIT 1)"
            f" WHERE j.owner = 'explore' AND ({_ORIGIN_KIND}) = 'search'"
            " AND length(trim(json_extract(r.request_json, '$.query'))) > 0"
            f" {where} ORDER BY j.created_at DESC, r.rowid DESC LIMIT ?",
            (*params, limit + 1),
        ).fetchall()
    return Recent(
        items=[Search.model_validate(dict(row)) for row in rows[:limit]],
        next_id=rows[limit - 1]["id"] if len(rows) > limit else None,
    )


@router.get("/searches")
async def searches(kb: KbDep, limit: Annotated[int, Query(ge=1, le=100)] = 36,
                   after_id: str | None = None) -> Recent:
    return await kb_call(_recent, kb, limit, after_id)
