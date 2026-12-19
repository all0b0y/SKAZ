"""Private Electron-main contracts for BB chat bindings and activations."""
from __future__ import annotations

from typing import Annotated, Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, model_validator

from ..api.schemas_chats import KbDiscussFinding, KbSend
from ..api.schemas_search import KbChatSearchRulesUpdate
from ..store.database import MAX_DB_INT

Identifier = Annotated[str, Field(pattern=r"^[a-zA-Z0-9_-]+$", max_length=128)]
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


BindingScope = Annotated[
    AllSources | SessionSources | GroupSources | MaterialSources | FindingSources,
    Field(discriminator="kind"),
]


class BbThread(_Input):
    chat_id: Identifier
    thread_id: Identifier
    project_id: Identifier
    host_id: Identifier
    provider_id: ProviderId


class BbBind(BbThread):
    scope: BindingScope
    title: str | None = Field(default=None, max_length=300)
    model: str | None = Field(default=None, min_length=1, max_length=200)
    search_rules: KbChatSearchRulesUpdate | None = None
    parent_chat_id: Identifier | None = None
    expected_parent_scope_revision: Revision | None = None
    expected_library_id: Identifier | None = None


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
    model: str | None
    discuss_finding: KbDiscussFinding | None = None
    recording_material_id: str | None = None


class BbCitationReference(_Input):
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


class BbAnswerText(_Input):
    message_id: MessageId
    text: MessageText


class BbCompose(BbThread):
    request_id: Identifier | None = None
    input: KbSend
    answer: BbAnswerText | None = None
    plan_change: bool = Field(default=False, strict=True)


class BbMessage(BbAnswerText):
    role: Literal["user", "assistant"]
    reply_to: MessageId | None = None
    created_at: AwareDatetime | None = None


class BbTranscript(BbThread):
    messages: list[BbMessage] = Field(min_length=1, max_length=1000)

    @model_validator(mode="after")
    def bounded_ordered_messages(self) -> BbTranscript:
        if sum(len(message.text) for message in self.messages) > 2_000_000:
            raise ValueError("The transcript exceeds the projection limit.")
        ids: set[str] = set()
        questions: set[str] = set()
        for message in self.messages:
            if message.message_id in ids or not message.text.strip():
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


class BbSyncChat(_Input):
    chat_id: Identifier
    title: str | None = Field(default=None, max_length=400)
    configure: bool = False
    model: str | None = Field(default=None, max_length=200)
    effort: str | None = Field(default=None, max_length=80)
