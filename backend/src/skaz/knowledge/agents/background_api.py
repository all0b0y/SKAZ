"""Private authenticated control API called only from the Electron main process."""

from __future__ import annotations

from typing import Annotated, Literal, cast

from fastapi import APIRouter, Body, HTTPException, Path, Request
from pydantic import BaseModel, ConfigDict, Field

from ...native_io import disk_call
from ..store.database import KnowledgeDatabase
from .background_queue import MAX_TEXT_CHARS, BackgroundClaim, BackgroundQueue, BackgroundResult, LeaseLost
from .background_registry import background_routes

router = APIRouter(prefix="/kb/internal/bb/background", include_in_schema=False)
OpaqueID = Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{1,160}$")]
SequenceNumber = Annotated[int, Field(ge=0, le=9_007_199_254_740_990)]
ChunkText = Annotated[str, Field(max_length=MAX_TEXT_CHARS)]


class ClaimRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    library_id: str = Field(max_length=160, pattern=r"^[A-Za-z0-9_-]*$")


class Control(BaseModel):
    model_config = ConfigDict(extra="forbid")

    lease: str = Field(pattern=r"^[a-f0-9]{32}$")


class Reserve(Control):
    action: Literal["reserve"]
    project_id: OpaqueID


class Bind(Control):
    action: Literal["bind"]
    project_id: OpaqueID
    thread_id: OpaqueID
    message_id: OpaqueID


class Progress(Control):
    action: Literal["progress"]
    cursor: SequenceNumber
    chunks: list[tuple[SequenceNumber, ChunkText]] = Field(max_length=100)


class Finish(Control):
    action: Literal["finish"]
    result: BackgroundResult


class Simple(Control):
    action: Literal["heartbeat", "dispatch", "stop_unsafe", "cleanup", "release"]


def _queue(request: Request) -> BackgroundQueue:
    return BackgroundQueue(cast(KnowledgeDatabase, request.app.state.runtime.kb.db))


@router.get("/providers")
def providers() -> list[dict[str, str]]:
    return background_routes()


@router.post("/claim")
async def claim(request: Request, payload: ClaimRequest) -> BackgroundClaim | None:
    return await disk_call(_queue(request).claim, payload.library_id)


@router.post("/jobs/{job_id}")
async def control(
    request: Request,
    job_id: Annotated[str, Path(pattern=r"^[a-f0-9]{32}$")],
    payload: Annotated[Reserve | Bind | Progress | Finish | Simple, Body(discriminator="action")],
) -> BackgroundClaim | None:
    queue = _queue(request)
    lease = payload.lease
    try:
        if isinstance(payload, Reserve):
            await disk_call(queue.begin_reservation, job_id, lease, payload.project_id)
        elif isinstance(payload, Bind):
            await disk_call(
                queue.bind, job_id, lease, payload.project_id, payload.thread_id, payload.message_id,
            )
        elif isinstance(payload, Progress):
            await disk_call(queue.progress, job_id, lease, cursor=payload.cursor, chunks=payload.chunks)
        elif isinstance(payload, Finish):
            await disk_call(queue.finish, job_id, lease, payload.result)
        elif payload.action == "heartbeat":
            return await disk_call(queue.heartbeat, job_id, lease)
        else:
            handler = {
                "dispatch": queue.begin_dispatch,
                "stop_unsafe": queue.stop_unsafe,
                "cleanup": queue.cleanup,
                "release": queue.release,
            }[payload.action]
            await disk_call(handler, job_id, lease)
    except LeaseLost as error:
        raise HTTPException(status_code=409, detail="Background job lease was lost.") from error
    except ValueError as error:
        raise HTTPException(status_code=422, detail="Invalid background job data.") from error
    return None
