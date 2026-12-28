"""``/kb/memory``: what SKAZ remembers from the chats, as the user sees and corrects it (MEMORY-SPEC §6)."""
from __future__ import annotations

import sqlite3
from typing import Annotated, Literal, cast

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, ConfigDict

from ..errors import NotFound
from ..memory.service import AGENT_KEY, ChatMemory
from ..memory.store import IN_LIBRARY, Fact, current_facts
from ..memory.switch import memory_access
from ..study.agent import StudyAgent, choose, chosen
from .deps import kb_call
from .schemas_study import KbStudyAgent

#: Enough to look through; the rest is still in the memory.
FACTS = 500
NIGHTS = 14

router = APIRouter(prefix="/kb/memory", tags=["kb"])


class KbMemoryFact(BaseModel):
    id: int
    kind: Literal["fact", "rule", "plan", "habit"]
    text: str
    #: The version before this one, or "".
    was: str
    said_at: str
    ends_on: str | None
    #: The user's own words, or "" for a habit.
    quote: str
    #: The chat where it was said last.
    chat_id: str
    chat_title: str
    #: In how many chats.
    chats: int


class KbMemoryChange(BaseModel):
    change: Literal["merged", "replaced", "erased", "habit"]
    text: str


class KbMemoryNight(BaseModel):
    id: int
    at: str
    undone: bool
    changes: list[KbMemoryChange]


class KbMemory(BaseModel):
    enabled: bool
    facts: list[KbMemoryFact]
    #: Chats with a note of their own.
    episodes: int
    #: Chats that are not read yet.
    waiting: int
    #: Why reading has stopped for now, in plain words.
    problem: str | None
    next_try_at: str | None = None
    nights: list[KbMemoryNight]
    #: The Memory model; ``None``: as in chats.
    agent: KbStudyAgent | None


class KbMemoryPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: bool | None = None
    #: Sent as ``null``: back to as in chats.
    agent: KbStudyAgent | None = None


def _memory(request: Request) -> ChatMemory:
    return cast(ChatMemory, request.app.state.runtime.kb_memory)


MemoryDep = Annotated[ChatMemory, Depends(_memory)]


def _fact(connection: sqlite3.Connection, fact: Fact) -> KbMemoryFact:
    source = connection.execute(
        "SELECT s.quote, s.chat_id, t.title FROM memory_sources s JOIN chat_threads t ON t.id = s.chat_id "
        "WHERE s.fact_id = ? AND NOT s.against ORDER BY s.said_at DESC LIMIT 1", (fact.id,)).fetchone()
    return KbMemoryFact(id=fact.id, kind=fact.kind, text=fact.text, was=fact.was, said_at=fact.said_at,
                        ends_on=fact.ends_on, quote=source["quote"], chat_id=source["chat_id"],
                        chat_title=source["title"], chats=fact.chats)


def _nights(connection: sqlite3.Connection, library: str) -> list[KbMemoryNight]:
    """Nights that changed something in this library, newest first."""
    changes: dict[int, list[KbMemoryChange]] = {}
    for row in connection.execute(
            "SELECT c.night_id, c.change, f.text FROM memory_changes c "
            f"JOIN memory_facts f ON f.id = c.fact_id WHERE {IN_LIBRARY} "
            "ORDER BY c.night_id, c.change, c.fact_id", {"library": library}):
        changes.setdefault(row["night_id"], []).append(KbMemoryChange(change=row["change"], text=row["text"]))
    return [KbMemoryNight(id=row["id"], at=row["at"], undone=row["undone_at"] is not None,
                          changes=changes[row["id"]])
            for row in connection.execute("SELECT * FROM memory_nights ORDER BY id DESC")
            if row["id"] in changes][:NIGHTS]


def _view(memory: ChatMemory) -> KbMemory:
    library = memory.library()
    own = chosen(memory.kb.settings, AGENT_KEY)
    with (memory_access(memory.kb, protect=True, required=True) as access,
          memory.kb.db.read() as connection):
        # The user may manage disabled data, but never a partly erased generation.
        enabled, waiting = access.enabled(connection), memory.waiting()
        facts = current_facts(connection, library, memory.today())[:FACTS] if library else []
        return KbMemory(
            enabled=enabled, facts=[_fact(connection, fact) for fact in facts],
            episodes=connection.execute(
                "SELECT count(DISTINCT e.chat_id) FROM memory_episodes e WHERE NOT EXISTS ("
                "SELECT 1 FROM bb_chat_bindings b WHERE b.chat_id = e.chat_id AND b.library_id <> ?)",
                (library or "",)).fetchone()[0],
            waiting=waiting, problem=memory.problem, next_try_at=memory.next_try_at,
            nights=_nights(connection, library or ""),
            agent=None if own is None else KbStudyAgent(engine=own.engine, model=own.model,
                                                        effort=own.effort))


@router.get("")
async def read_memory(memory: MemoryDep) -> KbMemory:
    return await kb_call(_view, memory)


@router.patch("")
async def update_memory(body: KbMemoryPatch, memory: MemoryDep) -> KbMemory:
    if body.enabled is not None:
        await kb_call(memory.switch, body.enabled)
    if "agent" in body.model_fields_set:
        agent = body.agent
        await kb_call(choose, memory.kb.settings, None if agent is None else
                        StudyAgent(agent.engine, agent.model, agent.effort), AGENT_KEY)
        memory.retry()
    return await kb_call(_view, memory)


def _forget(memory: ChatMemory, fact_id: int) -> None:
    if not memory.forget(fact_id):
        raise NotFound("SKAZ no longer remembers this.")


@router.delete("/facts/{fact_id}", status_code=204)
async def forget_fact(fact_id: int, memory: MemoryDep) -> Response:
    await kb_call(_forget, memory, fact_id)
    return Response(status_code=204)


def _undo(memory: ChatMemory, night_id: int) -> KbMemory:
    if not memory.undo(night_id):
        raise NotFound("This can no longer be undone.")
    return _view(memory)


@router.post("/nights/{night_id}/undo")
async def undo_night(night_id: int, memory: MemoryDep) -> KbMemory:
    return await kb_call(_undo, memory, night_id)
