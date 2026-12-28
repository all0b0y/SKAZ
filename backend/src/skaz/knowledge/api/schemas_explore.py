"""Funnel, finding and reading-session contracts (B2)."""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal, cast

from pydantic import BaseModel, Field

from .schemas_explore_common import (
    KbAcknowledged,  # noqa: F401 (the manifest finds each route's response model here)
    KbContractRequest,
    KbDateWindow,
    KbEntityId,
    KbExploreJob,
    KbExploreJobState,
    KbExplorePageRef,
    KbJobs,  # noqa: F401 (the manifest finds each route's response model here)
    KbMaterialRef,
    KbPublicationDate,  # noqa: F401 (route response for the contract manifest)
    KbReadMarkValue,
)
from .schemas_science import SCIENCE_TOPIC_CHARS, KbScienceWork

KbFindingLabel = Literal["new", "extends", "contradicts", "branch", "covered"]
KbFindingChannel = Literal["continues", "branches", "search"]
#: EX3 (UX-2): New → Seen → Importing → In materials / Dismissed («Not for me»).
KbFindingState = Literal["new", "seen", "dismissed", "importing", "materials"]
#: FX-2: how a finding was imported into «From Explore».
KbImportedContent = Literal["pdf", "full_text", "abstract_only", "link_only"]
#: EX3 (UX-3): ``open`` — a free copy answered with text; ``paid`` — only the publisher has it.
KbFindingAccess = Literal["open", "paid", "unchecked"]
KbFindingsShow = Literal["active", "new", "seen", "dismissed"]
KbFindingsSort = Literal["for_you", "newest", "cited"]
KbFindingsType = Literal["preprint", "peer_reviewed", "review", "other"]


class KbSearchPlanItem(BaseModel):
    #: The own topic this item searches in (its hidden OpenAlex label applies), or ``None`` for plain text.
    area_id: KbEntityId | None
    #: What the user sees: the topic name or the typed text.
    label: str
    #: Exactly the words that leave the machine for this item.
    terms: list[Annotated[str, Field(min_length=1, max_length=72)]] = Field(max_length=6)


class KbWikiGapOrigin(KbContractRequest):
    kind: Literal["wiki_gap"]
    page_id: KbEntityId


class KbFindingOrigin(BaseModel):
    kind: Literal["search", "chat", "wiki_gap", "library"]
    chat_id: str | None = None
    chat_title: str | None = None
    page_id: str | None = None
    page_title: str | None = None
    note: str | None = None


class KbFunnelStart(KbContractRequest):
    origin: KbWikiGapOrigin | None = None
    area_id: KbEntityId | None = None
    #: The search line leaves as one science topic (C0-1): the same limit, checked before a run exists
    #: (review R1-12).
    query: Annotated[str, Field(max_length=SCIENCE_TOPIC_CHARS)] = ""
    dates: KbDateWindow | None = None
    channels: list[KbFindingChannel] = Field(
        default_factory=lambda: cast(list[KbFindingChannel], ["continues", "branches", "search"])
    )
    candidate_ids: list[KbEntityId] = Field(default_factory=list, max_length=100)
    #: EX2: "All your topics" — each of the largest top-level topics searches by its plan item.
    all_topics: bool = False
    #: EX2: the "Will search: …" line as the user left it (items removed/edited);
    #: ``None`` = the plan as built.
    plan: list[KbSearchPlanItem] | None = Field(default=None, max_length=8)
    #: Continue this topic. ``None``: the topic of the same request, or a new one.
    topic_id: KbEntityId | None = None


class KbSearchPlanRequest(KbContractRequest):
    """EX2: what a run would send, shown before it starts. Empty topic + empty text is not a plan."""

    area_id: KbEntityId | None = None
    query: Annotated[str, Field(max_length=SCIENCE_TOPIC_CHARS)] = ""
    all_topics: bool = False


class KbSearchPlan(BaseModel):
    items: list[KbSearchPlanItem]
    #: ``False`` with ``reason`` when there is nothing to search from (no topics yet, empty scope).
    ready: bool
    reason: str | None


KbCandidateOutcome = Literal["dropped_by_rules", "not_fit", "undecided", "covered", "new", "fits"]


class KbFunnelCandidate(BaseModel):
    """EX2: one work the run looked at, with where it stopped and why (the funnel on view)."""

    candidate_id: str
    work: KbScienceWork
    outcome: KbCandidateOutcome
    #: Plain words: the rule that dropped it, "Doesn't fit: …", "Already in your wiki: <page>".
    reason: str | None
    #: The user said "It fits" (it goes on; the paid novelty check still waits for a click).
    overridden: bool


class KbFunnelCandidates(BaseModel):
    items: list[KbFunnelCandidate]
    next_cursor: str | None


class KbSearchRound(BaseModel):
    """One round of a search: the words that left, or the citations of the papers that answer best."""

    kind: Literal["words", "citations"]
    terms: list[str]
    #: Papers it brought that no round before it had.
    found: int
    done: bool
    #: Catalogues that did not answer. The search went on without them.
    silent: list[Literal["openalex", "arxiv"]] = Field(default_factory=list)


class KbSearchNote(BaseModel):
    """What the user corrected while the search was running, in their words."""

    id: KbEntityId
    text: str


class KbSearchCorrection(KbContractRequest):
    text: Annotated[str, Field(min_length=2, max_length=300)]


class KbPaperElsewhere(BaseModel):
    """A paper this search found that another topic has already. It is shown there, here is the way to it."""

    work_id: KbEntityId
    title: str
    topic_id: KbEntityId
    topic_title: str


class KbFunnelRun(KbExploreJob):
    area_id: KbEntityId | None
    #: EX2: the plan the run used (what left the machine).
    plan: list[KbSearchPlanItem]
    task_id: KbEntityId | None
    query: str
    channels: list[KbFindingChannel]
    active_area_ids: list[KbEntityId]
    #: The topic the search belongs to. A search of an ordinary chat has none.
    topic_id: KbEntityId | None = None
    #: Empty for a search that asked once.
    rounds: list[KbSearchRound] = Field(default_factory=list)
    notes: list[KbSearchNote] = Field(default_factory=list)


class KbThesis(BaseModel):
    text: str
    label: KbFindingLabel
    wiki_refs: list[KbExplorePageRef]


class KbFinding(BaseModel):
    id: KbEntityId
    run_id: KbEntityId
    origin: KbFindingOrigin
    relevance: float | None = Field(ge=0, le=1)
    task_id: KbEntityId | None
    area_id: KbEntityId | None
    channel: KbFindingChannel
    label: KbFindingLabel
    work: KbScienceWork
    #: The area's path for the finding row ("AI › LLM agents").
    area_path: list[str]
    #: Why it matters; external text is data, and the wording is SKAZ's own.
    reason: str
    #: Wiki pages ``reason`` talks about.
    wiki_refs: list[KbExplorePageRef]
    theses: list[KbThesis]
    #: Continues: wiki sources this work cites ("cites Reflexion").
    cites_materials: list[KbMaterialRef]
    #: Branches: how many of the user's sources it shares ("shares 3 of your sources").
    shared_source_count: int
    #: N2: summary of the points already covered by the wiki.
    repeat_hint: str | None
    read_mark: KbReadMarkValue | None
    material_id: str | None
    text_available: Literal["pdf", "full_text", "abstract_only", "link_only", "unchecked"]
    created_at: datetime
    #: EX3: what the user did with this work (any search).
    state: KbFindingState = "new"
    access: KbFindingAccess = "unchecked"
    #: EX3: the page the reader opens — arXiv HTML, else an open PDF, else the publisher's page.
    read_url: str | None = None
    #: EX3: one line «New for you: …» — the first thesis the user's wiki does not have.
    new_line: str | None = None
    #: EX3: the abstract is real (not empty, not a «Research article: <title>» stub).
    has_abstract: bool = True
    #: EX3: the «Discuss» chat of this finding, once opened.
    discuss_chat_id: str | None = None
    #: FX-2: background import in progress and what content kind was imported once finished.
    importing: bool = False
    imported_content: KbImportedContent | None = None
    #: With which portion of its search the paper was shown. ``None``: it waits, or the search had none.
    portion: int | None = None
    brought_at: datetime | None = None
    #: The paper it brings the same idea as (a work id). It is shown under that one.
    same_as: KbEntityId | None = None


class KbFindingGroup(BaseModel):
    task_id: KbEntityId | None
    task_title: str | None
    #: The task's state for the group heading; ``null`` for findings outside a task.
    task_state: KbExploreJobState | None
    updated_at: datetime | None
    findings: list[KbFinding]


class KbFindings(BaseModel):
    groups: list[KbFindingGroup]
    origin_counts: dict[str, int] | None = None
    covered_count: int
    next_cursor: str | None
    checked_at: datetime | None
    full_text_key_hint_count: int


class KbFindingImported(BaseModel):
    finding_id: KbEntityId
    material_id: str | None = None
    content: KbImportedContent = "full_text"
    importing: bool = False
    #: EX3 (UX-11): Explore adds to the «From Explore» folder without the wiki; the wiki comes later.
    to_wiki: bool = False


class KbSearch(BaseModel):
    """EX3 (UX-12): one Explore search in the side list (a funnel run)."""

    id: KbEntityId
    name: str
    owner: Literal["explore", "weekly"]
    #: SKAZ started it by itself, because the user watches the topic.
    watch: bool = False
    origin: KbFindingOrigin
    area_id: KbEntityId | None
    query: str
    #: FX-1 / FX-5: the English search terms sent to OpenAlex (shown in header and empty state).
    terms: list[str] = Field(default_factory=list)
    state: KbExploreJobState
    stage: str
    stop_reason: str | None
    checkpoint_id: KbEntityId | None
    checkpoint_revision: int | None
    #: ``found`` → ``fit`` → ``new`` (the funnel line) and how many had no text to read.
    found: int
    after_rules: int = 0
    decided: int = 0
    fit: int
    undecided: int = 0
    novelty_checked: int = 0
    new: int
    no_text: int
    #: Findings not opened, dismissed or added — the «+N».
    unseen: int
    #: Findings that wait for "Next papers".
    waiting: int = 0
    rounds: list[KbSearchRound] = Field(default_factory=list)
    notes: list[KbSearchNote] = Field(default_factory=list)
    elsewhere: list[KbPaperElsewhere] = Field(default_factory=list)
    created_at: datetime
    updated_at: datetime


class KbSearches(BaseModel):
    items: list[KbSearch]
    #: Searches run side by side up to this many; the rest wait (``queued``).
    parallel_limit: int


class KbSearchRename(KbContractRequest):
    name: Annotated[str, Field(min_length=1, max_length=120)]


class KbDiscussion(BaseModel):
    finding_id: KbEntityId
    chat_id: str
    material_id: str | None = None
