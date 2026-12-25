"""Explore topics: the list, one topic with its dossier and papers, and its conversation."""
from __future__ import annotations

from typing import Annotated, cast

from fastapi import APIRouter, Depends, Path, Query, Request

from ..explore.topics import TopicDesk
from ..explore.watching import Watcher
from .contract_routes import ERROR_RESPONSES, ContractRoute, service_for
from .schemas_explore_common import KbAcknowledged
from .schemas_topics import (
    KbAsideReturn,
    KbExploreOverview,
    KbTopic,
    KbTopicChat,
    KbTopicMerge,
    KbTopicNext,
    KbTopicNote,
    KbTopicNoteChange,
    KbTopicNoteCreate,
    KbTopicPage,
    KbTopicPapers,
    KbTopicPapersShow,
    KbTopics,
    KbTopicUpdate,
    KbWatchReports,
    KbWatchReportsShow,
)

router = APIRouter(prefix="/kb/explore", tags=["kb-explore"], route_class=ContractRoute,
                   responses=ERROR_RESPONSES)


def get_topics(request: Request) -> TopicDesk:
    return cast(TopicDesk, service_for(request, "topics"))


def get_watcher(request: Request) -> Watcher:
    return cast(Watcher, service_for(request, "watcher"))


Topics = Annotated[TopicDesk, Depends(get_topics)]
EntityPath = Annotated[str, Path(min_length=1, max_length=128, pattern=r"^[a-zA-Z0-9_-]+$")]


@router.get("/topics", response_model=KbTopics)
async def list_topics(topics: Topics, archived: bool = False) -> KbTopics:
    return await topics.topics(archived)


@router.get("/overview", response_model=KbExploreOverview)
async def explore_overview(topics: Topics) -> KbExploreOverview:
    """The papers behind the charts on the entrance, and what each step of the searches kept."""
    return await topics.overview()


@router.get("/topics/{topic_id}", response_model=KbTopicPage)
async def read_topic(topic_id: EntityPath, topics: Topics) -> KbTopicPage:
    return await topics.topic(topic_id)


@router.get("/topics/{topic_id}/papers", response_model=KbTopicPapers)
async def topic_papers(
    topic_id: EntityPath, topics: Topics, show: KbTopicPapersShow = "all", cursor: str | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 30,
) -> KbTopicPapers:
    return await topics.papers(topic_id, show, cursor, limit)


@router.post("/topics/{topic_id}/next", response_model=KbTopicNext)
async def next_papers(topic_id: EntityPath, topics: Topics) -> KbTopicNext:
    """The next papers: those that wait, else the search goes wider, else a new one with other words."""
    return await topics.next(topic_id)


@router.put("/topics/{topic_id}", response_model=KbTopic)
async def update_topic(topic_id: EntityPath, body: KbTopicUpdate, topics: Topics) -> KbTopic:
    """Name, question, face, pin, archive and watching. What is not sent stays as it is."""
    return await topics.update(topic_id, body)


@router.post("/topics/{topic_id}/merge", response_model=KbTopic)
async def merge_topic(topic_id: EntityPath, body: KbTopicMerge, topics: Topics) -> KbTopic:
    """Searches and dossier move into the other topic. The answer is that topic."""
    return await topics.merge(topic_id, body)


@router.delete("/topics/{topic_id}", response_model=KbAcknowledged)
async def delete_topic(topic_id: EntityPath, topics: Topics) -> KbAcknowledged:
    """Searches and dossier go; Materials stay. Its conversations have to be deleted before."""
    return await topics.delete(topic_id)


@router.post("/topics/{topic_id}/notes", response_model=KbTopicNote)
async def add_note(topic_id: EntityPath, body: KbTopicNoteCreate, topics: Topics) -> KbTopicNote:
    return await topics.add_note(topic_id, body)


@router.put("/topics/{topic_id}/notes/{note_id}", response_model=KbTopicNote)
async def change_note(
    topic_id: EntityPath, note_id: EntityPath, body: KbTopicNoteChange, topics: Topics
) -> KbTopicNote:
    """The answer is a new version. The one before it can be brought back."""
    return await topics.change_note(topic_id, note_id, body)


@router.delete("/topics/{topic_id}/notes/{note_id}", response_model=KbAcknowledged)
async def remove_note(topic_id: EntityPath, note_id: EntityPath, topics: Topics) -> KbAcknowledged:
    return await topics.remove_note(topic_id, note_id)


@router.post("/topics/{topic_id}/notes/{note_id}/restore", response_model=KbTopicNote)
async def restore_note(topic_id: EntityPath, note_id: EntityPath, topics: Topics) -> KbTopicNote:
    return await topics.restore_note(topic_id, note_id)


@router.post("/topics/{topic_id}/nights/{night_id}/undo", response_model=KbAcknowledged)
async def undo_night(topic_id: EntityPath, night_id: EntityPath, topics: Topics) -> KbAcknowledged:
    """Puts back what SKAZ tidied in the dossier. No later night does it again."""
    return await topics.undo_night(topic_id, night_id)


@router.post("/topics/{topic_id}/aside/return", response_model=KbAcknowledged)
async def return_paper(topic_id: EntityPath, body: KbAsideReturn, topics: Topics) -> KbAcknowledged:
    """A paper that was set aside may be offered again."""
    return await topics.return_paper(topic_id, body.work_id)


@router.post("/topics/{topic_id}/chat", response_model=KbTopicChat)
async def open_topic_chat(topic_id: EntityPath, topics: Topics) -> KbTopicChat:
    """The conversation with the topic's specialist, the same one every time."""
    return await topics.open_chat(topic_id)


@router.post("/chat", response_model=KbTopicChat)
async def open_main_chat(topics: Topics) -> KbTopicChat:
    """An empty conversation with the main agent of Explore."""
    return await topics.open_main_chat()


@router.post("/reports", response_model=KbWatchReports)
async def show_reports(body: KbWatchReportsShow, watcher: Annotated[Watcher, Depends(get_watcher)]
                       ) -> KbWatchReports:
    """What watching brought, for a conversation with the main agent. A new one joins the first that asks."""
    return await watcher.show(body.chat_id)
