"""Private Electron-main contracts for BB chat bindings and activations."""
from __future__ import annotations

from typing import Annotated, Literal, Self

from pydantic import AwareDatetime, Base64Bytes, BaseModel, ConfigDict, Field, model_validator

from ..api.schemas_chats import KbDiscussFinding, KbMessageInput, KbQuote, KbSend
from ..api.schemas_search import KbChatSearchRulesUpdate
from ..store.database import MAX_DB_INT

Identifier = Annotated[str, Field(pattern=r"^[a-zA-Z0-9_-]+$", max_length=128)]
FileId = Annotated[str, Field(pattern=r"^file-[0-9a-f]{32}$")]
ProviderId = Literal["codex", "acp-hermes-agent", "acp-opencode"]
Revision = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]


class _Input(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class AllSources(_Input):
    kind: Literal["all"]


class SessionSources(_Input):
    kind: Literal["session"]
    material_id: Identifier


class GroupSources(_Input):
    kind: Literal["group"]
    folder_id: Identifier


class MaterialSources(_Input):
    kind: Literal["material"]
    material_id: Identifier


class FindingSources(_Input):
    kind: Literal["finding"]
    finding_id: Identifier


class TopicSources(_Input):
    """The specialist of one Explore topic: reads the library and the topics, writes its own dossier."""

    kind: Literal["topic"]
    topic_id: Identifier


class ExploreSources(_Input):
    """The main agent of Explore: reads the library and every topic."""

    kind: Literal["explore"]


BindingScope = Annotated[
    AllSources | SessionSources | GroupSources | MaterialSources | FindingSources | TopicSources
    | ExploreSources,
    Field(discriminator="kind"),
]
#: Conversations SKAZ itself opens. Their kind never changes, and no other chat can become one.
FIXED_SCOPES = frozenset({"finding", "topic", "explore"})


class BbThread(_Input):
    chat_id: Identifier
    thread_id: Identifier
    project_id: Identifier
    host_id: Identifier
    provider_id: ProviderId


class BbBind(BbThread):
    scope: BindingScope
    title: str | None = Field(default=None, max_length=300)
    title_auto: bool = False
    model: str | None = Field(default=None, min_length=1, max_length=200)
    search_rules: KbChatSearchRulesUpdate | None = None
    parent_chat_id: Identifier | None = None
    expected_parent_scope_revision: Revision | None = None
    expected_library_id: Identifier | None = None
    effort: str | None = Field(default=None, max_length=50)
    continuation: bool = False
    continuation_version: str | None = Field(default=None, max_length=256)
    include_history: bool = False
    shared_files: list[FileId] = Field(default_factory=list, max_length=50)


class BbActivate(BbThread):
    request_id: Identifier
    expected_scope_revision: Revision | None = None
    # Explicit Send now bypasses BB's normal dispatch hook.
    dispatch_message_id: Identifier | None = None
    replace_active: bool = False


class BbRevoke(BbThread):
    activation_id: Identifier


class BbSetScope(BbThread):
    scope: BindingScope
    expected_scope_revision: Revision


class BbBinding(BbThread):
    library_id: str
    scope: BindingScope
    scope_revision: str
    archived_at_ms: int | None
    title: str
    title_auto: bool = False
    model: str | None
    effort: str | None = None
    continuation_leaf_id: Identifier | None = None
    parent_chat_id: Identifier | None = None
    expected_parent_scope_revision: Revision | None = None
    continuation: bool = False
    continuation_version: str | None = None
    include_history: bool = False
    shared_files: list[FileId] = Field(default_factory=list, max_length=50)
    discuss_finding: KbDiscussFinding | None = None
    recording_material_id: str | None = None


class BbCitationReference(_Input):
    quote: str | None = Field(default=None, max_length=4_000)
    material_id: Identifier
    seg: int = Field(ge=1, le=MAX_DB_INT, strict=True)


class BbCitations(BbThread):
    refs: list[BbCitationReference] = Field(max_length=100)


class BbMaterialRef(_Input):
    material_id: Identifier
    seg: int | None = Field(default=None, ge=1, le=MAX_DB_INT, strict=True)


class BbMaterialActivity(BbThread):
    refs: list[BbMaterialRef] = Field(max_length=1000)


MessageId = Annotated[str, Field(min_length=1, max_length=200, pattern=r"^[a-zA-Z0-9_.:-]+$")]
MessageText = Annotated[str, Field(min_length=1, max_length=200_000)]
NativeId = Annotated[str, Field(min_length=1, max_length=1024, pattern=r"^[^\x00-\x1f\x7f]+$")]


class BbAnswerText(_Input):
    message_id: MessageId
    text: MessageText


class BbContextMessage(_Input):
    message_id: NativeId
    role: Literal["user", "assistant"]
    text: MessageText


class BbContextChat(_Input):
    chat_id: Identifier
    messages: list[BbContextMessage] = Field(max_length=8)
    truncated: bool = False


class _Context(_Input):
    available_tokens: int | None = Field(default=None, strict=True, ge=0, le=100_000_000)
    chat_context: list[BbContextChat] = Field(default_factory=list, max_length=50)

    @property
    def context_budget(self) -> int:
        """Available input bytes, including the question and any late profile release."""
        free = self.available_tokens if self.available_tokens is not None else 128_000
        return free - min(16_384, (free + 1) // 2)

    def context_room(self, question: str) -> int:
        """A conservative byte estimate limits excerpts, never the user's own words."""
        return max(0, self.context_budget - len(question.encode()))

    @model_validator(mode="after")
    def bounded_context(self) -> _Context:
        if sum(len(item.text) for chat in self.chat_context for item in chat.messages) > 2_000_000:
            raise ValueError("The selected chats exceed the preview limit.")
        if len({chat.chat_id for chat in self.chat_context}) != len(self.chat_context):
            raise ValueError("A chat must appear only once.")
        return self


class BbSourceInput(KbSend):
    reader_anchor: str | None = Field(default=None, max_length=24_000)
    sources_revision: Revision | None = None

    def pinned_bytes(self) -> int:
        size = sum(len(quote.text.encode()) for quote in self.quotes)
        if self.selection:
            if self.selection.kind == "text":
                size += len(self.selection.text.encode())
            else:
                size += sum(len(item.label.encode()) for item in self.selection.items)
        return size

    @model_validator(mode="before")
    @classmethod
    def accept_legacy(cls, value: object) -> object:
        return value.model_dump() if type(value) is KbSend else value


class BbSavedInput(KbMessageInput):
    reader_anchor: str | None = Field(default=None, max_length=24_000, exclude_if=lambda x: x is None)
    sources_revision: Revision | None = Field(default=None, exclude_if=lambda x: x is None)


class BbAddFile(_Input):
    """A file from the user's disk by its path, or a pasted picture by its bytes."""

    path: str | None = Field(default=None, min_length=1, max_length=4096)
    name: str = Field(min_length=1, max_length=255, pattern=r"^[^/\\\x00-\x1f]+$")
    expected_size: int | None = Field(default=None, gt=0)
    data: Base64Bytes | None = Field(default=None, max_length=64 * 1024 * 1024, repr=False)

    @model_validator(mode="after")
    def one_source(self) -> Self:
        if (self.path is None) == (self.data is None):
            raise ValueError("Send a path or the bytes of the file.")
        return self


class BbFile(BaseModel):
    id: str
    name: str
    size: int
    kind: Literal["picture", "document", "material"]


class BbPreview(_Context):
    chat_id: Identifier | None = None
    host_id: Identifier | None = None
    project_id: Identifier | None = None
    scope: BindingScope = AllSources(kind="all")
    search_rules: KbChatSearchRulesUpdate | None = None
    input: BbSourceInput
    answer: BbAnswerText | None = None


class BbCompose(BbThread, _Context):
    request_id: Identifier | None = None
    input: BbSourceInput
    answer: BbAnswerText | None = None
    plan_change: bool = Field(default=False, strict=True)
    defer_profile: bool = Field(default=False, strict=True)
    context_reset: bool = Field(default=False, strict=True)

    @property
    def holds_profile(self) -> bool:
        return self.defer_profile and bool(self.request_id) and not self.plan_change


class BbMessage(BbAnswerText):
    text: str = Field(max_length=200_000)
    state: Literal["done", "interrupted", "cancelled", "failed"] = "done"
    quotes: list[KbQuote] = Field(default_factory=list, max_length=50)
    files: list[Annotated[str, Field(min_length=1, max_length=1000)]] = Field(
        default_factory=list, max_length=50)
    role: Literal["user", "assistant"]
    reply_to: MessageId | None = None
    created_at: AwareDatetime | None = None


class BbTranscript(BbThread):
    messages: list[BbMessage] = Field(min_length=1, max_length=1000)

    @model_validator(mode="after")
    def bounded_ordered_messages(self) -> BbTranscript:
        if sum(len(msg.text) + sum(len(q.text) for q in msg.quotes) + sum(map(len, msg.files))
               for msg in self.messages) > 2_000_000:
            raise ValueError("The transcript exceeds the projection limit.")
        ids: set[str] = set()
        questions: set[str] = set()
        for message in self.messages:
            if message.role == "assistant" and (message.quotes or message.files):
                raise ValueError("Only a question can have attachments.")
            if message.role == "user" and message.state != "done":
                raise ValueError("Only answers can be interrupted.")
            if message.message_id in ids or (not message.text.strip() and not message.files
                                             and not message.quotes and message.state == "done"):
                raise ValueError("The transcript includes a duplicate or empty message.")
            if message.reply_to is not None and (
                message.role != "assistant" or message.reply_to not in questions
            ):
                raise ValueError("The projected answer must reference an earlier user message.")
            ids.add(message.message_id)
            if message.role == "user":
                questions.add(message.message_id)
        return self


class BbSaveAnswer(BbTranscript):
    message_id: MessageId
    page_id: Identifier | None = None
    aliases: list[MessageId] = Field(default_factory=list, max_length=1000)


class BbTurnInputs(BbThread):
    check_only: bool = Field(default=False, strict=True)
    request_ids: list[Identifier] = Field(min_length=1, max_length=1000)


class BbCheckDispatch(BbThread):
    request_id: Identifier


class BbRelease(BbCheckDispatch):
    release_profile: bool = Field(default=False, strict=True)
    profile_hash: str | None = Field(default=None, pattern="^[0-9a-f]{64}$")


class BbComplete(BbCheckDispatch):
    answer_id: NativeId
    text: MessageText


class BbHistoryAnswer(_Input):
    """``question`` and ``asked_at``: only from a chat older than SKAZ's own copy."""

    request_id: Identifier
    text: str = Field(max_length=200_000)
    question: MessageText | None = None
    asked_at: AwareDatetime | None = None


class BbHistory(BbThread):
    """Answers BB still holds. ``partial``: more of this chat follows. ``whole``: all of it was read."""

    answers: list[BbHistoryAnswer] = Field(max_length=200)
    partial: bool = False
    whole: bool = False


class BbOpenChat(BaseModel):
    chat_id: str
    request_ids: list[str]
    whole: bool


class BbOpenChats(BaseModel):
    chats: list[BbOpenChat]


class BbSyncChat(_Input):
    provider_id: ProviderId | None = None
    chat_id: Identifier
    title: str | None = Field(default=None, max_length=400)
    configure: bool = False
    model: str | None = Field(default=None, max_length=200)
    effort: str | None = Field(default=None, max_length=50)
