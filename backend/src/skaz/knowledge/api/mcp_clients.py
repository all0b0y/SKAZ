"""Desktop-only management. Client tokens cannot issue or change permissions."""
from __future__ import annotations

from typing import Annotated, cast

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StringConstraints

from ...native_io import disk_call
from ..mcp.clients import ClientGrant
from ..mcp.server import McpServer

MaterialId = Annotated[str, StringConstraints(min_length=1, max_length=128)]
ClientName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]


class KbCreateMcpClient(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: ClientName
    library_id: MaterialId
    material_ids: list[MaterialId] = Field(min_length=1, max_length=100)
    chat_control: StrictBool = False


class KbIssuedMcpClient(BaseModel):
    id: str
    name: str
    material_ids: tuple[str, ...]
    available: bool
    chat_control: bool
    url: str
    token: str


class KbMcpClients(BaseModel):
    clients: list[ClientGrant]
    url: str
    library_id: str | None


def mcp(request: Request) -> McpServer:
    return cast(McpServer, request.app.state.runtime.kb_mcp)


Server = Annotated[McpServer, Depends(mcp)]
router = APIRouter(prefix="/kb/settings/mcp-clients", tags=["kb"])


@router.get("")
async def list_clients(server: Server) -> KbMcpClients:
    library_id, clients = await disk_call(server.clients.snapshot)
    return KbMcpClients(clients=clients, url=server.url, library_id=library_id)


@router.post("", status_code=201)
async def issue_client(body: KbCreateMcpClient, response: Response, server: Server) -> KbIssuedMcpClient:
    try:
        grant, token = await disk_call(server.clients.issue, body.name, body.library_id, body.material_ids,
                                       body.chat_control)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    response.headers["Cache-Control"] = "no-store"
    return KbIssuedMcpClient(id=grant.id, name=grant.name, material_ids=grant.material_ids,
                             available=grant.available, chat_control=grant.chat_control, token=token,
                             url=server.url)


@router.delete("/{grant_id}", status_code=204)
async def revoke_client(grant_id: str, server: Server) -> None:
    await disk_call(server.clients.revoke, grant_id)
