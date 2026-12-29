"""FastAPI application factory."""

from __future__ import annotations

import asyncio
import logging
import os
import secrets
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager

import httpx
from fastapi import Depends, FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from .activity import current_activity
from .config import AppConfig
from .knowledge.api import ROUTERS as KB_ROUTERS
from .knowledge.logsafe import error_note
from .knowledge.mcp.bb_router import router as bb_control_router
from .knowledge.mcp.router import router as kb_mcp_router
from .knowledge.shutdown import close_knowledge
from .native_io import disk_call
from .routes import health, live, logs, sessions, settings
from .runtime import Runtime
from .schemas import Provider  # noqa: F401  (kept for OpenAPI clarity)
from .secrets import SecretStore
from .security import local_access_error, require_token
from .version import app_version

logger = logging.getLogger(__name__)

#: The startup library scan runs in the background; the app waits this long for a small library
#: before it starts answering (``/health``), never for the whole scan of a large one.
STARTUP_SCAN_WAIT_S = 1.0
LARGE_SCAN_GRACE_S = 0.6


def _log_scan_failure(task: asyncio.Task[None]) -> None:
    error = None if task.cancelled() else task.exception()
    if error is not None:
        logger.error("startup library scan failed: %s", error_note(error))


def create_app(
    config: AppConfig,
    *,
    secret_store: SecretStore | None = None,
    http_client: httpx.AsyncClient | None = None,
) -> FastAPI:
    runtime = Runtime(config, secret_store=secret_store, http_client=http_client)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        stopping = asyncio.Event()

        async def reconcile(*, defer: bool) -> None:
            if defer:
                # The durable index is already available. Reserve the first
                # request burst for health, library and the visible section
                # before walking many thousands of files in the disk worker.
                try:
                    await asyncio.wait_for(stopping.wait(), timeout=LARGE_SCAN_GRACE_S)
                    return
                except TimeoutError:
                    pass
            if not stopping.is_set():
                await disk_call(runtime.kb.rescan, verify_manifests=False)

        try:
            # Reopen the connected knowledge library (never creates one) and rescan it in the
            # background: the app answers meanwhile and the library says "indexing" (Electron
            # gives the backend 30 s to answer /health; a large library takes longer to scan).
            if await disk_call(runtime.kb.open_connected):
                wait_for_edits = await disk_call(runtime.kb.small_startup_index)
                scan = asyncio.create_task(
                    reconcile(defer=not wait_for_edits), name="kb-startup-scan",
                )
                scan.add_done_callback(_log_scan_failure)
                app.state.kb_startup_scan = scan
                if wait_for_edits:
                    await asyncio.wait({scan}, timeout=STARTUP_SCAN_WAIT_S)
            runtime.kb_auto_ingest.bind_loop(asyncio.get_running_loop())
            # Materials queued for the wiki when SKAZ last closed continue by themselves.
            runtime.kb_ingest.resume()
            # Outside edits of Wiki/ (every 2 s) and background connections when the user allowed them.
            await runtime.kb_wiki.start()
            # Imports outlive the process that started them: a paid job keeps
            # running at the provider, so re-attach instead of abandoning it.
            runtime.imports.resume()
            # Speech materials interrupted by the last shutdown settle in the background.
            await runtime.kb_speech.start()
            # The decision model SKAZ no longer offers gives way to the one it suggests, in the background.
            await runtime.kb_decisions.on_start()
            # An update can leave the agents without their connections. They come back in the background.
            runtime.accounts.on_start()
            # Agents' housekeeping in the background (Hermes' leftover sessions, once prepared).
            if os.environ.get("SKAZ_AGENT_RUNTIME") != "bb":
                runtime.kb_agents.start()
            # N6: agent sessions of deleted chats that an earlier run could not delete yet.
            runtime.kb_chats.start()
            # 0.4.0 B2: Explore runs paused by the last Quit (``app_exit``) go on.
            await runtime.kb_explore.on_start()
            # EX3 S4: topics waiting for their hidden OpenAlex label get it once, in the background.
            runtime.kb_areas.on_start()
            # 0.4.0 B6: a weekly check paused by Quit goes on, a missed week runs, the weekly timer starts.
            await runtime.kb_maintenance.on_start()
            # Topics the user watches are looked for new papers when their time has come.
            runtime.kb_watcher.on_start()
            # Chats that have paused are read into the memory, a few minutes after the start at the earliest.
            runtime.kb_memory.start()
            yield
        finally:
            stopping.set()
            if runtime.kb_me_migration is not None:
                await runtime.kb_me_migration
            # Agents and llama-server first, then the wiki services, within Electron's grace.
            await close_knowledge(runtime)
            await runtime.accounts.aclose()
            await runtime.codex_connection.close()
            await runtime.imports.close()
            await runtime.stop_native()
            await runtime.kb_speech.close()
            await runtime.http.aclose()
            runtime.close()

    app = FastAPI(title="SKAZ backend", version=app_version(), lifespan=lifespan)
    app.state.runtime = runtime

    @app.middleware("http")
    async def local_only(
        request: Request, call_next: Callable[[Request], Awaitable[JSONResponse]]
    ) -> JSONResponse:
        reason = local_access_error(request, config)
        if reason is not None:
            return JSONResponse(status_code=403, content={"detail": reason})
        token = current_activity.set(runtime.activity_log)
        try:
            return await call_next(request)
        except Exception as error:
            # QA E1: an exception that left this middleware made uvicorn close the kept-alive
            # socket after its 500, so the bridge's next request failed with "fetch failed".
            # Answer here instead: JSON 500 (string ``detail``), an id to match the log line.
            return _internal_error(request, error)
        finally:
            current_activity.reset(token)

    @app.exception_handler(RequestValidationError)
    async def validation_handler(_request: Request, error: RequestValidationError) -> JSONResponse:
        # Even field names in an invalid credential request may contain a pasted secret.
        if _request.url.path.startswith("/kb/accounts") or (
            _request.url.path.startswith("/kb/agents/") and _request.url.path.endswith("/accounts")
        ):
            return JSONResponse(status_code=422, content={"detail": "Invalid account request."})
        # docs/API.md requires a string detail on every error response.
        return JSONResponse(status_code=422, content={"detail": _describe_validation(error)})

    app.include_router(health.router)
    # WebSocket authentication is explicit in the route, not the HTTP dependency.
    app.include_router(live.router)
    protected = [Depends(require_token)]
    # Legacy routes the Knowledge Wiki still calls: recording options (/settings), the live
    # transcript of a recording and its status fallback (/sessions/{id}/live…, PATCH).
    app.include_router(settings.router, dependencies=protected)
    app.include_router(sessions.router, dependencies=protected)
    app.include_router(logs.router, dependencies=protected)
    for kb_router in KB_ROUTERS:
        app.include_router(kb_router, dependencies=protected)
    # MCP for agent runs: its own per-run bearer token, never the app token (Host/Origin checked above).
    app.include_router(bb_control_router, dependencies=protected)
    app.include_router(kb_mcp_router)
    return app


def _internal_error(request: Request, error: Exception) -> JSONResponse:
    error_id = f"err-{secrets.token_hex(4)}"
    # Route template, not the URL (ids only, no user text); the error's type and frames, no message.
    route = getattr(request.scope.get("route"), "path", None) or "unknown route"
    logger.error("unhandled error %s in %s %s: %s", error_id, request.method, route, error_note(error))
    return JSONResponse(status_code=500, content={
        "detail": f"Something went wrong inside SKAZ (error {error_id}). Try again; if it keeps "
                  "happening, send the logs from Settings.",
        "error_id": error_id,
    })


def _describe_validation(error: RequestValidationError) -> str:
    parts = []
    for item in error.errors():
        location = ".".join(str(piece) for piece in item.get("loc", ()) if piece != "body")
        parts.append(f"{location or 'body'}: {item.get('msg', 'invalid value')}")
    return "; ".join(parts) or "Invalid request."
