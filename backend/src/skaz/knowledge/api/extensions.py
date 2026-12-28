"""Authenticated desktop routes. The chat's per-run MCP bearer never authorizes these settings."""

from __future__ import annotations

from typing import Annotated, Any, Literal, cast

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field

from ...native_io import disk_call
from ..errors import NameRejected
from ..extensions.consent import clean_text, public_recipient
from ..extensions.service import Extensions
from .chats import ChatRoute


class KbExternalTool(BaseModel):
    name: str
    description: str = ""


class KbToolSource(BaseModel):
    kind: Literal["mcp", "skill"]
    name: str
    recipient: str | None = None
    tools: list[KbExternalTool] = Field(default_factory=list)
    trust: Literal["local", "verified", "unverified"] | None = None
    warning: str | None = None
    publisher: str | None = None
    version: str | None = None


class KbExternalItem(KbToolSource):
    alias: str | None = None
    description: str | None = None
    id: str
    url: str | None = None
    active: bool
    built_in: bool = False


class KbToolsSettings(BaseModel):
    mcp: list[KbExternalItem]
    skills: list[KbExternalItem]


class KbCheckSource(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["mcp", "skill"]
    url: str = Field(min_length=1, max_length=4096)


class KbCheckedSource(KbToolSource):
    check_id: str


class KbConnectSource(BaseModel):
    model_config = ConfigDict(extra="forbid")
    url: str = Field(min_length=1, max_length=4096)
    check_id: str = Field(min_length=1, max_length=120)
    acknowledge_unverified: bool = False


class KbSetToolActive(BaseModel):
    model_config = ConfigDict(extra="forbid")
    active: bool | None = None
    alias: str | None = Field(default=None, max_length=100)
    revoke: bool = False


class PaperToolUndo(BaseModel):
    model_config = ConfigDict(extra="forbid")
    undo_id: str = Field(pattern=r"^[A-Za-z0-9_-]{32}$")


class KbLocalResultFile(BaseModel):
    id: str
    name: str
    mime_type: str
    size: int
    data: str


def extensions(request: Request) -> Extensions:
    return cast(Extensions, request.app.state.runtime.kb_extensions)


Ext = Annotated[Extensions, Depends(extensions)]
router = APIRouter(prefix="/kb", tags=["kb"], route_class=ChatRoute)


def _public_source(raw: dict[str, Any]) -> dict[str, Any]:
    # Keep the exact source in main and in the backend ticket. Render only public metadata.
    output = dict(raw)
    for field in ("name", "description", "alias", "warning", "publisher"):
        if isinstance(output.get(field), str):
            output[field] = clean_text(output[field])
    for field in ("url", "recipient"):
        value = output.get(field)
        if isinstance(value, str):
            if value.startswith("file:"):
                output[field] = "SKILL.md" if field == "recipient" else None
            elif value.lower().startswith(("http://", "https://", "npx ", "uvx ")):
                output[field] = public_recipient(value)
    if raw.get("tools"):
        output["tools"] = [{"name": clean_text(tool["name"]),
                            "description": clean_text(tool.get("description") or "")}
                           for tool in raw["tools"]]
    return output


@router.get("/settings/tools")
async def list_tools(service: Ext) -> KbToolsSettings:
    settings = await disk_call(service.settings_view)
    return KbToolsSettings.model_validate({
        key: [_public_source(item) for item in items] for key, items in settings.items()
    })


@router.post("/settings/tools/check")
async def check_source(body: KbCheckSource, service: Ext) -> KbCheckedSource:
    source = await service.check_desktop(body.kind, body.url)
    return KbCheckedSource.model_validate(_public_source(source))


@router.post("/settings/tools", status_code=201)
async def add_source(body: KbConnectSource, service: Ext) -> KbExternalItem:
    item = await service.add(body.url, body.check_id, body.acknowledge_unverified)
    return KbExternalItem.model_validate(_public_source(item))


@router.patch("/settings/tools/{item_id}")
async def set_active(item_id: str, body: KbSetToolActive, service: Ext) -> KbExternalItem:
    if sum((body.active is not None, body.alias is not None, body.revoke)) != 1:
        raise NameRejected("Choose one change at a time.")
    if body.active is not None:
        item = await disk_call(service.toggle, item_id, body.active)
    else:
        item = await disk_call(service.change_connection, item_id, alias=body.alias, revoke=body.revoke)
    return KbExternalItem.model_validate(_public_source(item))


@router.post("/settings/tools/{item_id}/refresh")
async def refresh_tools(item_id: str, service: Ext) -> KbExternalItem:
    return KbExternalItem.model_validate(_public_source(await service.refresh_mcp(item_id)))


@router.delete("/settings/tools/{item_id}", status_code=204)
async def remove_source(item_id: str, service: Ext) -> None:
    await disk_call(service.remove, item_id)


@router.delete("/paper/tools/{item_id}", include_in_schema=False)
async def remove_paper_tool(item_id: str, service: Ext) -> PaperToolUndo:
    return PaperToolUndo(undo_id=await service.remove_for_paper(item_id))


@router.post("/paper/tools/{item_id}/undo", status_code=204, include_in_schema=False)
async def undo_paper_tool_removal(item_id: str, body: PaperToolUndo, service: Ext) -> None:
    await service.undo_removal(item_id, body.undo_id)


@router.get("/chats/{chat_id}/messages/{message_id}/files/{file_id}")
async def read_file(chat_id: str, message_id: str, file_id: str, service: Ext) -> KbLocalResultFile:
    return KbLocalResultFile.model_validate(await disk_call(service.file, chat_id, message_id, file_id))
