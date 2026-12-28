"""Pydantic models of ``/kb/chats`` and ``/kb/mentions`` (area C1, API-B2 §3).

Response models have no defaults unless the contract marks the field optional
(``?``): every other field is always present (``null`` when empty).
"""
from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, RootModel, field_validator

from ..agents.context_parts import ContextKind
from ..chats.export import ExportFormat
from ..chats.model import ToolStatus
from ..store.database import MAX_DB_INT
from .schemas import KbCitation, KbPageRef
from .schemas_agents import KbEngineId
from .schemas_blocks import KbAnswerBlockPart
from .schemas_search import KbChatSearchRulesUpdate
from .schemas_study import KbStudyPart
from .schemas_web import KbWebCitePart, KbWebSearchPart
from .schemas_wiki_fix import KbWikiFixPart

KbChatState = Literal["idle", "answering"]
KbChatFilter = Literal["all", "pinned", "recording"]
KbMessageRole = Literal["user", "assistant", "system"]
KbMessageState = Literal["streaming", "done", "interrupted", "failed", "cancelled"]
KbFailureKind = Literal["limit", "auth", "incompatible", "network", "cancelled", "other"]
KbFailureCode = Literal["HERMES_FALLBACK_POLICY_UNAVAILABLE"]
KbChatEventType = Literal["message", "delta", "part", "state", "title", "part_update", "removed"]
KbPermissionKind = Literal["create", "edit", "rename", "delete", "mcp_call", "mcp_connect", "skill_install"]
KbPermissionStatus = Literal["pending", "allowed", "denied", "cancelled", "undone"]
KbQuestionStatus = Literal["pending", "answered", "superseded", "cancelled"]

MAX_TEXT = 100_000
MAX_ITEMS = 50


class _Request(BaseModel):
    model_config = ConfigDict(extra="forbid")


class KbChatContextPart(BaseModel):
    kind: ContextKind
    characters: int = Field(ge=0)


class KbChatContextParts(BaseModel):
    parts: list[KbChatContextPart]


class KbRef(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["page", "material", "chat"]
    id: str = Field(min_length=1, max_length=200)
    title: str = Field(max_length=1_000)


class KbQuote(BaseModel):
    """A quote token in the question. ``source: "chat"`` is an earlier AI answer: context, not evidence."""

    model_config = ConfigDict(extra="forbid")

    source: Literal["page", "material", "chat"]
    id: str = Field(min_length=1, max_length=200)
    block_id: str | None = Field(default=None, max_length=200)
    seg: int | None = Field(default=None, ge=1, le=MAX_DB_INT)
    message_id: str | None = Field(default=None, max_length=200)
    text: str = Field(min_length=1, max_length=20_000)


class KbSelectedItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    #: The item's id in its block (``node:<id>`` / ``edge:<from>-><to>`` in a Mermaid flowchart).
    id: str = Field(min_length=1, max_length=200)
    #: A short label the user saw (the chip shows it).
    label: str = Field(max_length=300)


class KbTextSelection(_Request):
    """Words selected in one prior answer. Only the server resolves their citations."""

    kind: Literal["text"]
    message_id: str = Field(min_length=1, max_length=200)
    text: str = Field(min_length=1, max_length=8_000, pattern=r"\S")
    intent: Literal["explain", "wrong"]


class KbSelection(BaseModel):
    """P2: items picked in an earlier answer of this chat — one block (an answer block, or a Mermaid
    diagram ``mmd-…``) of one message, items by id. Checked against the stored answer when sent."""

    model_config = ConfigDict(extra="forbid")

    message_id: str = Field(min_length=1, max_length=200)
    block_id: str = Field(min_length=1, max_length=200)
    #: ``study`` (P3-c): «Ask the agent» on a test question — ``block_id`` is the test block, the one
    #: item its question.
    kind: Literal["block", "diagram", "study"]
    #: The block's own title (set by SKAZ from the stored block; ignored when sent).
    title: str | None = Field(default=None, max_length=300)
    items: list[KbSelectedItem] = Field(min_length=1, max_length=20)
    #: ``explain`` / ``wrong``: the «Explain more» / «That’s wrong» buttons; ``ask``: a typed question.
    intent: Literal["ask", "explain", "wrong"] = "ask"


# -- message parts ---------------------------------------------------------------


class KbKnowledgePart(BaseModel):
    """Informational declaration, no approval, execution state or invented duration."""

    type: Literal["knowledge"]


class KbTextPart(BaseModel):
    type: Literal["text"]
    #: Markdown; render it with the safe renderer (never as HTML).
    text: str


class KbTextOnlyPart(BaseModel):
    """V4 disclosure marker when the user explicitly sent with text only."""

    type: Literal["text_only"]
    label: str = "Text only · Image not analysed"


class KbCitePart(BaseModel):
    type: Literal["cite"]
    citation: KbCitation


class KbPagePart(BaseModel):
    type: Literal["page"]
    page: KbPageRef
    block_id: str | None
    #: ``False`` once the page is gone from the wiki: the chip says so instead of opening a dead end.
    available: bool = True


class KbConnectionFolder(BaseModel):
    folder_id: str
    folder_name: str
    text: str
    citation: KbCitation


class KbConnectionPart(BaseModel):
    type: Literal["connection"]
    folders: list[KbConnectionFolder]
    #: The agent's own conclusion (shown as "agent inference").
    inference: str
    page: KbPageRef | None


class KbToolTarget(BaseModel):
    type: Literal["material", "page"]
    id: str


class KbToolPart(BaseModel):
    type: Literal["tool"]
    #: SKAZ tool name (``skaz_read_page``…).
    name: str
    #: What the agent looked at, e.g. "Read page Entropy" (library titles: show as text).
    label: str
    #: N8: the material or wiki page it read (the chat overview's «Looked at»); ``None``: no one item.
    target: KbToolTarget | None = None
    call_id: str | None = None
    status: ToolStatus = "unknown"
    started_at: str | None = None
    duration_ms: int | None = Field(default=None, ge=0)
    found_materials: int | None = Field(default=None, ge=0)
    read_materials: int | None = Field(default=None, ge=0)


class KbPermissionSummary(BaseModel):
    added: int
    changed: int
    removed: int
    #: Always true for an agent's change: the user's own notes are never changed or removed.
    user_notes_untouched: bool


class KbPermissionChange(BaseModel):
    op: Literal["add", "replace", "remove"]
    block_id: str | None
    #: "Added" / "Changed" / "Removed".
    label: str
    #: Readable block text (citation links left out); ``null`` for an added / removed side.
    before: str | None
    after: str | None
    citations_before: int = Field(default=0, ge=0)
    citations_after: int = Field(default=0, ge=0)
    #: from_source / connection / explanation / user_note (the wiki label of the block).
    block_kind: str | None


class KbPermissionPart(BaseModel):
    """An agent's wiki change: waits for Allow / Allow in this chat / Deny, then shows what happened."""

    type: Literal["permission"]
    id: str
    kind: KbPermissionKind
    recipient: str | None = None
    arguments: dict[str, Any] | None = None
    engine: KbEngineId
    #: ``null`` for a page that is still to be created.
    page_id: str | None
    title: str
    status: KbPermissionStatus
    #: Allowed by an earlier "Allow in this chat" (the feed shows a row with Undo).
    auto: bool
    #: Deny: the user's reason for the agent; cancelled: why.
    reason: str | None
    summary: KbPermissionSummary
    changes: list[KbPermissionChange]
    #: Library-relative path of the page (``Wiki/Concepts/<Title>.md``).
    path: str | None = None
    #: Rename: the title it would get.
    new_title: str | None = None
    #: Rename / delete: how many other pages link to it (their links follow / are unlinked).
    linking_pages: int = 0
    #: Delete: how many links to it get unlinked.
    links_unlinked: int = 0
    #: The change was applied and can still be undone (``POST /kb/permissions/{id}/undo``).
    undoable: bool = False


class KbQuestionOption(BaseModel):
    label: str
    description: str
    recommended: bool


class KbQuestionPart(BaseModel):
    """An agent's question; answer now or later — or just write a message (it closes the question)."""

    type: Literal["question"]
    id: str
    engine: KbEngineId
    question: str
    #: Up to 4, the recommended one first.
    options: list[KbQuestionOption]
    allow_other: bool
    status: KbQuestionStatus
    #: The chosen option's label or the user's own answer; ``null`` while pending or superseded.
    answer: str | None


class KbMemoryPart(BaseModel):
    """An agent's change of «Я» (N6): «Remembered: …» / «Updated skill "…"» with Undo
    (``POST /kb/me/edits/{edit_id}/undo``); ``undone`` once it was undone."""

    type: Literal["memory"]
    edit_id: str
    skill_id: str
    skill_title: str
    action: Literal["create", "append", "replace", "delete"]
    summary: str
    undone: bool


class KbFilePart(BaseModel):
    type: Literal["file"]
    id: str
    name: str
    mime_type: str
    size: int


class KbMessagePart(RootModel[Annotated[
    KbFilePart | KbKnowledgePart | KbTextPart | KbTextOnlyPart | KbCitePart | KbWebCitePart | KbPagePart
                                        | KbConnectionPart | KbToolPart
                                        | KbPermissionPart | KbQuestionPart | KbStudyPart
                                        | KbWebSearchPart | KbMemoryPart
                                        | KbAnswerBlockPart | KbWikiFixPart,
                                        Field(discriminator="type")]]):
    pass


# -- messages and chats ----------------------------------------------------------


class KbFailure(BaseModel):
    kind: KbFailureKind
    #: Plain words for the "Answer interrupted" card.
    message: str
    #: When a limit resets (ISO-8601 UTC), if the agent said so.
    retry_at: str | None
    #: Stable reason when a client must distinguish a recovery action.
    code: KbFailureCode | None


class KbMessageInput(BaseModel):
    text: str
    mentions: list[KbRef]
    quotes: list[KbQuote]
    #: Material ids attached with "+" (created by /kb/materials/* or /kb/imports first).
    attachments: list[str]
    #: P2: the items picked in an earlier answer this question is about (the chip «📍 …»).
    selection: KbSelection | KbTextSelection | None = None
    text_only: bool = False


class KbMessage(BaseModel):
    id: str
    #: Order of the message in its chat (1, 2, 3…).
    seq: int
    role: KbMessageRole
    created_at: str
    #: Agent that wrote an answer (or that a ``system`` switch message names).
    engine: KbEngineId | None
    model: str | None
    state: KbMessageState
    #: Sent for every message; the default accepts older responses without a measurement.
    work_duration_ms: int | None = Field(default=None, ge=0)
    parts: list[KbMessagePart]
    failure: KbFailure | None
    #: Wiki page this answer was saved to ("Save to wiki").
    saved_page_id: str | None
    #: User messages only: what was in the composer.
    input: KbMessageInput | None


class KbDiscussFinding(BaseModel):
    """FX-3: the Explore finding a Discuss chat is about (bound to its material when added, else its card)."""

    finding_id: str
    title: str
    material_id: str | None = None
    importing: bool = False


class KbChatSummary(BaseModel):
    archived: bool = False
    id: str
    title: str
    pinned: bool
    engine: KbEngineId
    model: str | None
    effort: str | None
    created_at: str
    updated_at: str
    last_preview: str
    #: Chat opened by "Record" for this recording (the agent knows it).
    recording_material_id: str | None
    folder_ids: list[str]
    state: KbChatState
    #: A new answer the user has not opened yet.
    unread: bool
    #: An agent's permission request or question in this chat waits for the user ("Waiting for you").
    #: Always sent; the default only keeps 0.3.0 clients and fixtures that don't know it valid.
    waiting_for_user: bool = False
    #: 0.4.0 B3: this chat is a research task's own chat (its id); ``null`` for every other chat.
    research_task_id: str | None = None
    #: FX-3: set when this chat was opened by Explore's «Discuss» on a finding.
    discuss_finding: KbDiscussFinding | None = None


class KbArchivedChats(BaseModel):
    chats: list[KbChatSummary]


class KbBranchParent(BaseModel):
    id: str
    title: str
    seq: int


class KbChat(KbChatSummary):
    branch_of: KbBranchParent | None = None
    messages: list[KbMessage]
    #: Pass as ``after`` to ``GET /kb/chats/{id}/events``.
    cursor: int


class KbChatCreate(_Request):
    title: str | None = Field(default=None, max_length=200)
    #: ``null`` = the default agent (Settings → Models).
    engine: KbEngineId | None = None
    model: str | None = Field(default=None, max_length=200)
    effort: str | None = Field(default=None, max_length=50)
    recording_material_id: str | None = Field(default=None, max_length=200)
    #: Rules chosen in the draft composer, committed with the chat before its first answer.
    search_rules: KbChatSearchRulesUpdate | None = None

    @field_validator("search_rules")
    @classmethod
    def initial_rules_are_local(cls, value: KbChatSearchRulesUpdate | None) -> KbChatSearchRulesUpdate | None:
        if value is not None and value.as_global:
            raise ValueError("Save global search settings separately before creating a chat.")
        return value


class KbChatLastChoice(_Request):
    """A choice made in the New chat field before the chat exists (models screen v2)."""

    engine: KbEngineId
    #: ``null`` = as set in the agent.
    model: str | None = Field(default=None, max_length=200)
    effort: str | None = Field(default=None, max_length=50)


class KbChatPatch(_Request):
    title: str | None = Field(default=None, max_length=200)
    pinned: bool | None = None
    engine: KbEngineId | None = None
    #: ``null`` = the agent's default model.
    model: str | None = Field(default=None, max_length=200)
    effort: str | None = Field(default=None, max_length=50)


class KbOpenContext(_Request):
    open_page_id: str | None = Field(default=None, max_length=200)
    open_material_id: str | None = Field(default=None, max_length=200)
    #: The deck or test block open now ("Agent sees", W2): the agent is told its card or question.
    open_study_id: str | None = Field(default=None, max_length=200)
    #: The paper open beside a conversation of Explore, by its work id. Ordinary chats ignore it.
    open_paper_id: str | None = Field(default=None, max_length=200)


class KbSendTarget(_Request):
    engine: KbEngineId
    model: str | None = Field(default=None, max_length=200)
    effort: str | None = Field(default=None, max_length=50)


class KbSend(_Request):
    """Send a message with non-whitespace text or saved attachments. An attachment caption may be blank."""

    text: str = Field(max_length=MAX_TEXT)
    mentions: list[KbRef] = Field(default_factory=list, max_length=MAX_ITEMS)
    quotes: list[KbQuote] = Field(default_factory=list, max_length=MAX_ITEMS)
    attachments: list[Annotated[str, Field(min_length=1, max_length=200)]] = Field(default_factory=list,
                                                                                  max_length=MAX_ITEMS)
    context: KbOpenContext = Field(default_factory=KbOpenContext)
    #: P2: the items picked in an earlier answer of this chat that the question is about.
    selection: KbSelection | KbTextSelection | None = None
    text_only: bool = False
    expected_target: KbSendTarget | None = None


class KbMessageEdit(_Request):
    """Your question, changed (``…/messages/{id}/edit``): what was open when it was asked is kept."""

    text: str = Field(min_length=1, max_length=MAX_TEXT)
    mentions: list[KbRef] = Field(default_factory=list, max_length=MAX_ITEMS)
    quotes: list[KbQuote] = Field(default_factory=list, max_length=MAX_ITEMS)
    attachments: list[Annotated[str, Field(min_length=1, max_length=200)]] = Field(default_factory=list,
                                                                                  max_length=MAX_ITEMS)
    text_only: bool = False


class KbVisualPreflightRequest(_Request):
    chat_id: str | None = Field(default=None, max_length=200)
    engine: KbEngineId | None = None
    model: str | None = Field(default=None, max_length=200)
    text: str = Field(default="", max_length=MAX_TEXT)
    mentions: list[KbRef] = Field(default_factory=list, max_length=MAX_ITEMS)
    quotes: list[KbQuote] = Field(default_factory=list, max_length=MAX_ITEMS)
    attachments: list[Annotated[str, Field(min_length=1, max_length=200)]] = Field(default_factory=list,
                                                                                  max_length=MAX_ITEMS)
    context: KbOpenContext = Field(default_factory=KbOpenContext)


class KbCompatibleModel(BaseModel):
    engine: KbEngineId
    model_id: str
    label: str
    provider: str


class KbVisualLocator(BaseModel):
    material_id: str
    source_kind: str
    page: int | None
    timestamp_ms: int | None
    label: str


class KbVisualPreflightResponse(BaseModel):
    requires_visual: bool
    supported: bool
    engine: KbEngineId
    model_id: str | None
    state: Literal["supported", "unsupported", "unverified"]
    reason_code: str | None
    title: str | None
    detail: str | None
    text_only_available: bool
    draft_preserved: bool
    locator: KbVisualLocator | None
    compatible_models: list[KbCompatibleModel]


class KbSendResult(BaseModel):
    user: KbMessage
    assistant: KbMessage


class KbChatEvent(BaseModel):
    """``delta`` appends ``text`` to the message's last text part; ``part`` appends a new part;
    ``part_update`` replaces the message's part with the same ``type`` and ``id`` (permission, question,
    study); ``removed`` takes the message out of the chat (an edited question's later messages)."""

    seq: int
    type: KbChatEventType
    #: ``null`` for chat-level events (``title``).
    message_id: str | None
    text: str | None = None
    part: KbMessagePart | None = None
    message: KbMessage | None = None


class KbChatEvents(BaseModel):
    events: list[KbChatEvent]
    cursor: int


class KbChatListEvents(BaseModel):
    """Chats changed since the cursor (all chats when the cursor is unknown to the server)."""

    chats: list[KbChatSummary]
    cursor: int


class KbSavedAnalysis(KbPageRef):
    """The analysis page "Save to wiki" wrote, and what it left out (decision 9, 2026-10-21)."""

    #: E.g. "Saved without 1 diagram: it has no quotes from your materials."; ``null`` when complete.
    warning: str | None


class KbChatExport(BaseModel):
    file_name: str
    format: ExportFormat
    content: str


class KbMentions(BaseModel):
    pages: list[KbPageRef]
    materials: list[KbRef]
    chats: list[KbRef]


class KbPermissionDecide(_Request):
    decision: Literal["allow", "allow_chat", "deny"]
    #: Deny: an optional reason for the agent.
    reason: str | None = Field(default=None, max_length=500)


class KbQuestionAnswer(_Request):
    """Exactly one: the index of an option, or the user's own answer."""

    option_index: int | None = Field(default=None, ge=0, le=3)
    text: str | None = Field(default=None, min_length=1, max_length=10_000)
