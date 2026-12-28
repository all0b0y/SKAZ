"""``POST /kb/mcp``: the MCP endpoint. Mounted WITHOUT the app token; it checks its own per-run bearer.

Not part of the renderer API: hidden from OpenAPI, so ``types.gen.ts`` and
the Electron route policy never see it. Loopback Host/Origin are enforced by
the app-wide ``local_only`` middleware like every other route.
"""
from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Awaitable, Callable, Coroutine
from typing import Any, cast

from fastapi import APIRouter, Request, Response
from fastapi.responses import JSONResponse, StreamingResponse

from ...native_io import disk_call
from .bb_bindings import BbBindingConflict
from .bb_models import Identifier
from .bb_runtime import BbChatMcp
from .server import MAX_BODY_BYTES, UNAUTHORIZED, McpReply, McpServer

#: Seconds between keep-alive comments on a call that waits for the user.
KEEPALIVE_S = 20.0

router = APIRouter(prefix="/kb/mcp", include_in_schema=False)


@router.post("")
async def mcp_post(request: Request) -> Response:
    server = cast(McpServer, request.app.state.runtime.kb_mcp)
    return await _serve(request, server)


def _unauthorized() -> JSONResponse:
    return JSONResponse({"detail": UNAUTHORIZED}, status_code=401,
                        headers={"WWW-Authenticate": "Bearer", "Cache-Control": "no-store"})


@router.post("/bb/{thread_id}/profile/{message_id}")
async def bb_queued_profile(thread_id: str, message_id: Identifier, request: Request) -> Response:
    app = request.app.state.runtime
    runtime = cast(BbChatMcp, app.kb_bb_mcp)
    headers = {"Cache-Control": "no-store"}
    try:
        text = await disk_call(runtime.queued_profile, thread_id, request.headers, message_id, app.kb_bb_me)
    except BbBindingConflict as exc:
        return JSONResponse({"detail": exc.code}, status_code=409, headers=headers)
    if text is None:
        return _unauthorized()
    return JSONResponse({"text": text}, headers=headers)


@router.post("/bb/{thread_id}/dispatch/{message_id}")
async def bb_dispatch(thread_id: str, message_id: Identifier, request: Request) -> Response:
    runtime = cast(BbChatMcp, request.app.state.runtime.kb_bb_mcp)
    try:
        async with request.app.state.runtime.accounts.lock:
            if not await disk_call(runtime.dispatch_message, thread_id, request.headers, message_id):
                return _unauthorized()
    except BbBindingConflict as exc:
        return JSONResponse({"detail": exc.code}, status_code=409, headers={"Cache-Control": "no-store"})
    return Response(status_code=204, headers={"Cache-Control": "no-store"})


@router.post("/bb/{thread_id}")
async def bb_mcp_post(thread_id: str, request: Request) -> Response:
    runtime = cast(BbChatMcp, request.app.state.runtime.kb_bb_mcp)

    async def check_auth() -> bool:
        return await disk_call(runtime.authorize, thread_id, request.headers)

    if not await check_auth():
        return _unauthorized()
    response = await _serve(request, runtime.server, post_authorize=check_auth)
    # A read finishing after a changed scope, archive, or revoke cannot deliver old data.
    # Streamed responses run post_authorize inside _waiting after the tool call finishes.
    if not isinstance(response, StreamingResponse) and not await check_auth():
        return _unauthorized()
    response.headers["Cache-Control"] = "no-store"
    return response


async def _serve(
    request: Request, server: McpServer, *,
    post_authorize: Callable[[], Awaitable[bool]] | None = None,
) -> Response:
    if not server.authorized(request.headers):
        # Before reading a byte of the body: an unauthenticated sender can't make SKAZ buffer it.
        reply = await server.handle(headers=request.headers, body=b"")
    else:
        declared = request.headers.get("content-length")
        too_large = declared is not None and declared.isdigit() and int(declared) > MAX_BODY_BYTES
        body = b"" if too_large else await _bounded_body(request)
        too_large = too_large or len(body) > MAX_BODY_BYTES
        if not too_large and server.waits_for_user(request.headers, body):
            return StreamingResponse(
                _waiting(server.handle(headers=request.headers, body=body), post_authorize=post_authorize),
                media_type="text/event-stream",
                headers={"Cache-Control": "no-store"},
            )
        reply = await server.handle(headers=request.headers, body=body, too_large=too_large)
    if reply.body is None:
        return Response(status_code=reply.status, headers=reply.headers)
    return JSONResponse(reply.body, status_code=reply.status, headers=reply.headers)


async def _waiting(
    reply: Coroutine[Any, Any, McpReply], *,
    post_authorize: Callable[[], Awaitable[bool]] | None = None,
) -> AsyncIterator[bytes]:
    """The reply of a call that waits for the user, as one SSE message after keep-alive comments.

    Hermes 0.22.1 reads its MCP HTTP stream with ``read=300.0`` s (``tools/mcp_tool_transport.py:571``):
    a byte every :data:`KEEPALIVE_S` keeps a wait for Allow / Deny open. If the client goes away the
    call is cancelled — the broker then records the request as cancelled.
    """
    task = asyncio.ensure_future(reply)
    try:
        while not task.done():
            done, _pending = await asyncio.wait({task}, timeout=KEEPALIVE_S)
            if not done:
                yield b": waiting for the user\n\n"
        result = task.result()
        body = result.body or {}
        if result.status == 401 or (post_authorize is not None and not await post_authorize()):
            identity = body.get("id") if isinstance(body, dict) else None
            if identity is not None:
                denied = {
                    "jsonrpc": "2.0", "id": identity, "error": {"code": -32001, "message": UNAUTHORIZED},
                }
                yield b"event: message\ndata: " + json.dumps(denied, ensure_ascii=False).encode() + b"\n\n"
            return
        yield b"event: message\ndata: " + json.dumps(body, ensure_ascii=False).encode() + b"\n\n"
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


async def _bounded_body(request: Request) -> bytes:
    """The body, read until one byte past the limit at most (a chunked body has no declared length)."""
    chunks: list[bytes] = []
    size = 0
    async for chunk in request.stream():
        chunks.append(chunk)
        size += len(chunk)
        if size > MAX_BODY_BYTES:
            break
    return b"".join(chunks)


@router.get("")
@router.delete("")
@router.get("/bb/{thread_id}")
@router.delete("/bb/{thread_id}")
async def mcp_other() -> Response:
    # No standalone SSE stream and no sessions to end (Streamable HTTP allows 405 for both).
    return Response(status_code=405, headers={"Allow": "POST"})
