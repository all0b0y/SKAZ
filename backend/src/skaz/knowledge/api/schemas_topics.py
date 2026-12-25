"""Explore topics: a question the user works on, with its searches, papers, dossier and conversation."""
from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, Field

from .schemas_explore import KbFinding, KbSearch
from .schemas_explore_common import KbContractRequest, KbCount, KbEntityId

KbTopicShape = Literal["round", "pebble", "square", "drop", "hill", "clover", "flower", "star"]
KbTopicColor = Literal["ink", "clay", "petrol", "plum", "moss", "ochre", "slate", "rose"]
KbTopicEyes = Literal["dot", "tall", "wide", "big", "near"]
#: What the newest search of the topic does: works, waits for the user, failed, or nothing runs.
KbTopicState = Literal["searching", "paused", "failed", "idle"]
#: The parts of a dossier: what is known, what is still unclear, answers kept from the main agent.
KbTopicNoteKind = Literal["known", "unclear", "saved"]
KbTopicPapersShow = Literal["all", "open", "added", "dismissed"]

NOTE_CHARS = 1_200
NOTE_PAPERS = 12
TopicTitle = Annotated[str, Field(min_length=1, max_length=200)]
NoteText = Annotated[str, Field(min_length=1, max_length=NOTE_CHARS)]
NotePapers = Annotated[list[KbEntityId], Field(max_length=NOTE_PAPERS)]


class KbTopicFace(KbContractRequest):
    shape: KbTopicShape
    color: KbTopicColor
    eyes: KbTopicEyes


class KbTopicCounts(BaseModel):
    searches: KbCount
    #: Works the searches looked at.
    found: KbCount
    #: Papers on the topic: the sum of the four below.
    papers: KbCount
    new: KbCount
    seen: KbCount
    added: KbCount
    dismissed: KbCount


class KbTopic(BaseModel):
    id: KbEntityId
    title: str
    #: Earlier names, and the names of topics merged into this one. All of them still find it.
    past_titles: list[str]
    #: What the user wanted to find out, in their words.
    ask: str
    face: KbTopicFace
    pinned: bool
    archived: bool
    #: The conversation, once it was opened.
    chat_id: str | None
    state: KbTopicState
    counts: KbTopicCounts
    created_at: datetime
    #: The newest of: a change of the topic, its search, a message in its conversation.
    active_at: datetime
    #: When the user last wrote in the conversation.
    asked_at: datetime | None


class KbTopics(BaseModel):
    items: list[KbTopic]


class KbExploreShown(BaseModel):
    """One paper of the overview: enough for a dot on a chart and a way to open it."""

    work_id: KbEntityId
    topic_id: KbEntityId
    title: str
    year: int | None
    #: When a search first brought it.
    found_at: datetime
    #: ``compared``: read against the wiki and not shown, because the wiki already has it.
    state: Literal["added", "shown", "dismissed", "compared"]


class KbExploreFunnel(BaseModel):
    """How many papers of a topic each step kept, over all its searches."""

    topic_id: KbEntityId
    found: KbCount
    on_topic: KbCount
    compared: KbCount
    shown: KbCount


class KbExploreOverview(BaseModel):
    #: Newest first. Archived topics are left out.
    papers: list[KbExploreShown]
    funnel: list[KbExploreFunnel]


class KbTopicPaperRef(BaseModel):
    """The name stays with the note, also when the search that found the paper is deleted."""

    work_id: KbEntityId
    title: str
    url: str | None = None


class KbTopicNote(BaseModel):
    id: KbEntityId
    kind: KbTopicNoteKind
    text: str
    papers: list[KbTopicPaperRef]
    author: Literal["specialist", "user", "night"]
    #: The version before this one. It can be brought back.
    replaces: KbEntityId | None
    #: Papers that bring the same idea as those the line rests on. They back it up and are not its source.
    also: list[KbTopicPaperRef] = Field(default_factory=list)
    created_at: datetime


class KbTopicPage(BaseModel):
    topic: KbTopic
    notes: list[KbTopicNote]
    #: Newest first.
    searches: list[KbSearch]
    #: Conversations bound to the topic. The app deletes them before it deletes the topic.
    chat_ids: list[str]


class KbTopicPapers(BaseModel):
    items: list[KbFinding]
    next_cursor: str | None


class KbTopicNext(BaseModel):
    """What "next papers" did. ``papers``: a portion that was waiting is shown. ``wider``: the search goes on
    with more papers. ``search``: a new search with other words. ``running``: one is at work already."""

    did: Literal["papers", "wider", "search", "running"]
    run_id: KbEntityId
    portion: int | None = None


class KbTopicChat(BaseModel):
    chat_id: str


class KbTopicUpdate(KbContractRequest):
    title: TopicTitle | None = None
    ask: Annotated[str, Field(max_length=1_000)] | None = None
    face: KbTopicFace | None = None
    pinned: bool | None = None
    archived: bool | None = None


class KbTopicMerge(KbContractRequest):
    into: KbEntityId


class KbTopicNoteCreate(KbContractRequest):
    kind: KbTopicNoteKind
    text: NoteText
    work_ids: NotePapers = Field(default_factory=list)


class KbTopicNoteChange(KbContractRequest):
    kind: KbTopicNoteKind | None = None
    text: NoteText | None = None
    work_ids: NotePapers | None = None
