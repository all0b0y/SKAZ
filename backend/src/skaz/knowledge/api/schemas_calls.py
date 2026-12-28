"""What the main agent of Explore did: whom it asked, what it did for the user, and what came back."""
from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, Field

from .schemas_explore_common import KbContractRequest, KbCount, KbEntityId
from .schemas_topics import KbTopicPaperRef

#: ask: a one-time copy of a specialist answered. open: the way into a topic. peek: a specialist looked into
#: the conversation with the main agent. The others change something and can be taken back.
KbCallKind = Literal["ask", "open", "search", "add", "pin", "unpin", "archive", "restore", "watch", "unwatch",
                     "sort", "peek"]
#: waiting: the user has to allow the paper catalogues first.
KbCallState = Literal["running", "waiting", "done", "failed", "undone"]
NOTE_TO_SPECIALIST_CHARS = 600


class KbCallStatement(BaseModel):
    """What a paper says. ``checked``: SKAZ found the quoted passage in the text the copy was given."""

    text: str
    paper: KbTopicPaperRef
    quote: str = ""
    checked: bool = False


class KbCallRead(BaseModel):
    paper: KbTopicPaperRef
    full_text: bool
    part: bool = False


class KbCallAnswer(BaseModel):
    from_papers: list[KbCallStatement]
    #: What the copy concludes from it. Not a statement of a paper.
    conclusion: str = ""
    #: What the papers of the topic do not say.
    missing: str = ""
    read: list[KbCallRead] = Field(default_factory=list)


class KbCallSorted(BaseModel):
    """What became of the papers the user went through."""

    #: To go to Materials, and how many of them are there.
    to_keep: KbCount
    kept: KbCount
    #: They could not be added and go on waiting.
    failed: KbCount
    removed: KbCount


class KbExploreCall(BaseModel):
    id: KbEntityId
    chat_id: str
    kind: KbCallKind
    state: KbCallState
    topic_id: KbEntityId | None
    #: Stays readable after the topic is deleted.
    topic_title: str
    #: The question, the words of the search or the note to the specialist.
    text: str = ""
    created_at: datetime
    answer: KbCallAnswer | None = None
    #: How many questions in a row went to this topic, this one included.
    in_a_row: KbCount = 0
    #: Lines of the dossier made from this answer by the user.
    saved: bool = False
    #: open: the user asked for it, so the screen goes there by itself.
    go: bool = False
    #: open: other topics the user may have meant.
    others: list[KbEntityId] = Field(default_factory=list)
    run_id: KbEntityId | None = None
    #: search: started one, went on with the next papers, or corrected the one that runs.
    act: Literal["start", "next", "correct"] = "start"
    #: search: the topic did not exist before.
    new_topic: bool = False
    #: watch: how often.
    every: Literal["week", "day"] | None = None
    sorted: KbCallSorted | None = None
    paper: KbTopicPaperRef | None = None
    material_id: str | None = None
    can_undo: bool = False


class KbExploreCalls(BaseModel):
    items: list[KbExploreCall]


class KbTopicHandoff(BaseModel):
    """A note from the main agent to the specialist. ``texts``: every wording, the newest last."""

    id: KbEntityId
    texts: list[str]
    #: The specialist has not received it yet.
    waiting: bool
    created_at: datetime


class KbTopicHandoffs(BaseModel):
    items: list[KbTopicHandoff]


class KbTopicNoteToSpecialist(KbContractRequest):
    text: Annotated[str, Field(min_length=1, max_length=NOTE_TO_SPECIALIST_CHARS)]


class KbTopicHandoffCreate(KbTopicNoteToSpecialist):
    #: The conversation with the main agent the user comes from.
    chat_id: str = Field(min_length=1, max_length=200)


class KbPaperRemoved(KbContractRequest):
    work_id: KbEntityId
    #: Why, for the trace in the dossier. Empty: the user's own choice without a word.
    reason: str = Field(default="", max_length=400)


class KbTopicSort(KbContractRequest):
    #: The conversation of the topic, where the step stands.
    chat_id: str = Field(min_length=1, max_length=200)
    keep: list[KbEntityId] = Field(default_factory=list, max_length=100)
    remove: list[KbPaperRemoved] = Field(default_factory=list, max_length=100)


class KbTopicHandoffTaken(BaseModel):
    text: str
