"""Write the verified BB Markdown alongside legacy chat, page and material files."""
from __future__ import annotations

from fastapi import APIRouter, Request
from pydantic import Field, model_validator

from ..api.deps import kb_call
from ..api.export import BB_PROJECTION_REQUIRED, render_legacy_chats, write_chosen
from ..api.schemas_wiki2 import KbExportItemsRequest, KbExportItemsResult
from ..chats.export import file_name as safe_file_name
from ..errors import LibraryUnavailable, NotFound
from ..wiki.export import ChatFile
from .bb_bindings import BbBindingConflict, BbChatBindings
from .bb_models import BbThread, Revision

router = APIRouter(include_in_schema=False)


class _Projection(BbThread):
    scope_revision: Revision
    file_name: str = Field(min_length=4, max_length=123)
    markdown: str = Field(min_length=1, max_length=4_000_000)


class _BatchExport(KbExportItemsRequest):
    chats: list[_Projection] = Field(default_factory=list, max_length=500)

    @model_validator(mode="after")
    def selected_chats_only(self) -> _BatchExport:
        selected = {item.id for item in self.items if item.type == "chat"}
        projected = {chat.chat_id for chat in self.chats}
        if not projected <= selected or len(projected) != len(self.chats):
            raise ValueError("Each projection must belong to a distinct selected chat.")
        if sum(len(chat.markdown) for chat in self.chats) > 12_000_000:
            raise ValueError("The selected conversations exceed the batch export limit.")
        return self


def _write(bindings: BbChatBindings, body: _BatchExport,
           rendered: dict[str, ChatFile | str]) -> KbExportItemsResult:
    kb = bindings.kb
    verified: set[str] = set()
    with kb.writing(), kb.db.read() as connection:
        for chat in body.chats:
            rendered[chat.chat_id] = BB_PROJECTION_REQUIRED
            try:
                binding = bindings.resolve(connection, chat, allow_archived=True)
            except (BbBindingConflict, LibraryUnavailable, NotFound):
                continue
            if binding.grant_revision != chat.scope_revision or not chat.markdown.strip():
                continue
            if not chat.file_name.endswith(".md") or safe_file_name(chat.file_name[:-3]) != chat.file_name:
                continue
            rendered[chat.chat_id] = ChatFile(chat.file_name, chat.markdown)
            verified.add(chat.chat_id)
        return write_chosen(kb, body, rendered, verified=frozenset(verified))


@router.post("/export-items")
async def export_batch(body: _BatchExport, request: Request) -> KbExportItemsResult:
    runtime = request.app.state.runtime
    rendered = await render_legacy_chats(body, runtime.kb_chats)
    return await kb_call(_write, runtime.kb_bb_mcp.bindings, body, rendered)
