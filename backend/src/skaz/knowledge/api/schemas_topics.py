"""Explore topics: a question the user works on, with its searches, papers, dossier and conversation."""
from __future__ import annotations

from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import BaseModel, Field

from ..answer_blocks.canvas import KbCanvasBlock
from .schemas_explore import KbFinding, KbSearch
from .schemas_explore_common import KbContractRequest, KbCount, KbEntityId, KbStopReason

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


class KbTopicWatch(BaseModel):
    """SKAZ looks for new papers of this topic by itself, while it is open."""

    every: Literal["week", "day"]
    #: ``None`` while it sleeps.
    next_at: datetime | None
    #: It stopped by itself: portions in a row were left unopened. Choosing how often wakes it up.
    asleep: bool
    #: Why the last check has not finished. It is tried again every hour.
    held_by: KbStopReason | None = None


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
    #: ``None``: the topic is not watched.
    watch: KbTopicWatch | None = None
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
    #: A drawing the user kept from an answer. ``text`` is what it is called.
    canvas: KbCanvasBlock | None = None
    created_at: datetime


class KbAsidePaper(BaseModel):
    """The trace of a paper that was set aside. It stays when its search is deleted, and the paper is not
    offered again under any of its ids."""

    work_id: KbEntityId
    title: str
    author: str | None
    year: int | None
    url: str | None
    #: What the paper says, in one line.
    gist: str
    #: Empty: the user chose «Not now».
    reason: str
    at: datetime


class KbTopicNightChange(BaseModel):
    #: ``merged``: the line said the same as another one. ``answered``: a question that has its answer.
    did: Literal["merged", "answered"]
    #: The line that went, and the one it repeats or that answers it.
    text: str
    by: str


class KbTopicNight(BaseModel):
    """What SKAZ tidied in the dossier while the user was away. It can be taken back."""

    id: KbEntityId
    at: datetime
    changes: list[KbTopicNightChange]


class KbTopicPage(BaseModel):
    topic: KbTopic
    notes: list[KbTopicNote]
    #: Newest first.
    searches: list[KbSearch]
    #: Conversations bound to the topic. The app deletes them before it deletes the topic.
    chat_ids: list[str]
    #: Papers that were set aside here, the newest first.
    aside: list[KbAsidePaper] = Field(default_factory=list)
    #: Nights of the last days that changed the dossier, the newest first.
    nights: list[KbTopicNight] = Field(default_factory=list)


class KbAsideReturn(KbContractRequest):
    work_id: KbEntityId


class KbSortPaper(BaseModel):
    paper: KbFinding
    #: What the specialist would do. ``None``: it has not said yet.
    advice: Literal["keep", "remove"] | None
    why: str


class KbTopicSortingAsk(KbContractRequest):
    #: Ask the agent about papers it has not advised on. Without it the answer comes at once.
    advise: bool = False


class KbTopicSorting(BaseModel):
    """Papers of a topic that wait for the user's decision."""

    items: list[KbSortPaper]
    #: All that wait. ``items`` are the first of them.
    total: KbCount
    #: The agent was asked and did not answer.
    silent: bool = False


class KbTopicPapers(BaseModel):
    items: list[KbFinding]
    next_cursor: str | None


class KbTopicNext(BaseModel):
    """What "next papers" did. ``papers``: a portion that was waiting is shown. ``wider``: the search goes on
    with more papers. ``search``: a new search with other words. ``running``: one is at work already."""

    did: Literal["papers", "wider", "search", "running"]
    run_id: KbEntityId
    portion: int | None = None


class KbTopicName(BaseModel):
    topic_id: KbEntityId
    title: str


class KbReportTopic(KbTopicName):
    papers: list[KbFinding]


class KbWatchReport(BaseModel):
    """One message about every watched topic."""

    id: KbEntityId
    created_at: datetime
    #: Topics with new papers. A paper whose place a stronger one took is not here any more.
    topics: list[KbReportTopic]
    #: Topics that were looked through and had nothing new.
    quiet: list[KbTopicName]
    #: Topics where watching stopped by itself.
    asleep: list[KbTopicName]


class KbWatchReports(BaseModel):
    items: list[KbWatchReport]


class KbWatchReportsShow(KbContractRequest):
    #: The conversation with the main agent on the screen.
    chat_id: str = Field(min_length=1, max_length=200)


class KbTopicChat(BaseModel):
    chat_id: str


class KbTopicUpdate(KbContractRequest):
    title: TopicTitle | None = None
    ask: Annotated[str, Field(max_length=1_000)] | None = None
    face: KbTopicFace | None = None
    pinned: bool | None = None
    archived: bool | None = None
    watch: Literal["week", "day", "off"] | None = None


class KbTopicMerge(KbContractRequest):
    into: KbEntityId


class KbTopicNoteCreate(KbContractRequest):
    kind: KbTopicNoteKind
    text: NoteText
    work_ids: NotePapers = Field(default_factory=list)
    #: ``KbCanvasBlock`` of an answer, as the screen has it. It is checked again.
    canvas: dict[str, Any] | None = None


class KbTopicNoteChange(KbContractRequest):
    kind: KbTopicNoteKind | None = None
    text: NoteText | None = None
    work_ids: NotePapers | None = None
