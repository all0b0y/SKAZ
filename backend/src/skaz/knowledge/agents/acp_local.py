"""Local ACP v1, in a fresh macOS sandbox with one SKAZ MCP endpoint per turn.

This path does not install agents, load a personal profile, sign in, or authorize a
native shell, a stored external server, a hosted provider, or ordinary network use.
Existing vendor adapters still own their own supported authentication and policies.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import sys
from collections.abc import AsyncIterator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any
from urllib.parse import urlsplit

from ...native_io import disk_call
from ...visual_transport041.payloads import NDJSON_MAX_FRAME_BYTES
from ..errors import NameRejected
from ..install.system import kill_group
from ..processes import CHILDREN
from .acp_catalog import LocalAcpCatalog
from .acp_client import METHOD_NOT_FOUND, PROTOCOL_VERSION, AcpClosed, AcpConnection, AcpError
from .engine import (
    AgentEvent,
    AgentTurn,
    Completed,
    EngineId,
    EngineStatus,
    Failed,
    FailureKind,
    ModelOption,
    TextDelta,
)
from .history import seed_history
from .mcp_access import MCP_SERVER_NAME, MCP_TOOL_PREFIX, McpAccess, McpAccessProvider

SANDBOX = Path('/usr/bin/sandbox-exec')
START_SECONDS = 12
TURN_SECONDS = 300
NOT_READY = 'This local ACP adapter needs the macOS SKAZ sandbox. It was not started.'


def _mcp_port(access: McpAccess) -> int:
    try:
        url = urlsplit(access.url)
        if (url.scheme == 'http' and url.hostname == '127.0.0.1' and url.path == '/kb/mcp'
                and url.port and not (url.username or url.password or url.query or url.fragment)):
            return url.port
    except ValueError:
        pass
    raise NameRejected('A local ACP turn requires a scoped SKAZ loopback endpoint.')


def _sandbox(binary: Path, work: Path, port: int) -> str:
    exe, folder = (json.dumps(str(p), ensure_ascii=False) for p in (binary, work))
    return f'''
        (version 1) (deny default)
        (allow process-exec (literal {exe}))
        ; dyld needs the root directory itself, not its descendants.
        (allow file-read* (literal "/"))
        (allow file-read-data
            (literal {exe}) (subpath {folder})
            (subpath "/System/Library") (subpath "/usr/lib") (subpath "/private/var/db/dyld")
            (literal "/dev/null") (literal "/dev/urandom"))
        (allow file-map-executable
            (literal {exe}) (subpath "/System/Library") (subpath "/usr/lib") (subpath "/private/var/db/dyld"))
        (allow file-write* (subpath {folder}) (literal "/dev/null"))
        (allow sysctl-read)
        (allow network-outbound (remote ip "localhost:{port}"))
    '''


async def _requests(method: str, _: Mapping[str, Any]) -> dict[str, Any]:
    if method == 'session/request_permission':
        return {'outcome': {'outcome': 'cancelled'}}
    raise AcpError(METHOD_NOT_FOUND, 'SKAZ does not grant ACP filesystem or terminal capabilities.')


@dataclass
class _Run:
    process: asyncio.subprocess.Process | None = None
    cancelled: bool = False
    sent: bool = False


class LocalAcpEngine:
    def __init__(self, ident: EngineId, name: str, catalog: LocalAcpCatalog, work: Path,
                 mcp: McpAccessProvider | None) -> None:
        self.id = ident
        self.display_name = name
        self._catalog = catalog
        self._work = work
        self._mcp = mcp
        self._runs: dict[str, _Run] = {}

    async def status(self) -> EngineStatus:
        try:
            await disk_call(self._catalog.verified, self.id)
        except NameRejected as error:
            return EngineStatus(self.id, installed=False, reason=error.message)
        if sys.platform != 'darwin' or not SANDBOX.is_file():
            return EngineStatus(self.id, installed=True, incompatible=True, reason=NOT_READY)
        return EngineStatus(self.id, installed=True, approved_local=True,
                            reason='Approved local ACP command. Provider sign-in is not checked.')

    async def models(self) -> Sequence[ModelOption]:
        return ()

    async def interrupt(self, run_id: str) -> None:
        run = self._runs.get(run_id)
        if run is not None:
            run.cancelled = True
            if self._mcp is not None:
                self._mcp.revoke(run_id)
            if run.process is not None and run.process.returncode is None:
                kill_group(run.process.pid)

    async def revoke_running(self) -> None:
        for run_id in tuple(self._runs):
            await self.interrupt(run_id)

    async def run(self, turn: AgentTurn) -> AsyncIterator[AgentEvent]:
        run_id = turn.run_id
        if (not turn.owner_chat or turn.profile_mode != 'skaz' or not turn.tools or self._mcp is None
                or turn.session or turn.response_schema is not None or turn.visuals
                or turn.model or turn.effort):
            yield Failed(run_id, 'incompatible', 'Local ACP is only for owner chats with SKAZ tools and the '
                         'command’s default configuration.', unsent=True, permanent=True)
            return
        if sys.platform != 'darwin' or not SANDBOX.is_file():
            yield Failed(run_id, 'incompatible', NOT_READY, unsent=True, permanent=True)
            return
        if run_id in self._runs:
            raise ValueError('This ACP turn is already running.')
        run = self._runs[run_id] = _Run()
        terminal: AgentEvent = Completed(run_id)
        try:
            command = await disk_call(self._catalog.verified, self.id)
            if run.cancelled:
                raise NameRejected('The answer was stopped.')
            self._work.mkdir(mode=0o700, parents=True, exist_ok=True)
            with TemporaryDirectory(prefix='turn-', dir=self._work) as path:
                root = Path(path).resolve()
                work = root / 'work'
                work.mkdir(mode=0o700)
                binary = await disk_call(command.stage, root)
                if command != await disk_call(self._catalog.verified, self.id) or run.cancelled:
                    raise NameRejected('ACP command approval changed before launch.')
                access = self._mcp.grant(run_id, turn.tools)
                port = _mcp_port(access)
                profile = _sandbox(binary, work, port)
                proc = await asyncio.create_subprocess_exec(
                    str(SANDBOX), '-p', profile, str(binary), *command.arguments, cwd=work,
                    env={'HOME': str(work), 'TMPDIR': str(work), 'PATH': '/usr/bin:/bin',
                         'LANG': 'en_US.UTF-8', 'XDG_CONFIG_HOME': str(work / 'config'),
                         'XDG_DATA_HOME': str(work / 'data'), 'XDG_CACHE_HOME': str(work / 'cache')},
                    stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.DEVNULL, start_new_session=True, limit=NDJSON_MAX_FRAME_BYTES,
                )
                run.process = proc
                CHILDREN.add(proc, group=True)
                assert proc.stdin is not None and proc.stdout is not None
                connection = AcpConnection(proc.stdout, proc.stdin, on_request=_requests)
                try:
                    if command != await disk_call(self._catalog.verified, self.id) or run.cancelled:
                        raise NameRejected('ACP command approval changed before the prompt.')
                    session_id = await self._session(connection, work, access)
                    if command != await disk_call(self._catalog.verified, self.id) or run.cancelled:
                        raise NameRejected('ACP command approval changed before the prompt.')
                    async for piece in self._prompt(connection, session_id, turn, run):
                        yield piece
                finally:
                    self._mcp.revoke(run_id)
                    await connection.close()
                    if proc.returncode is None:
                        kill_group(proc.pid)
                    try:
                        await proc.wait()
                    finally:
                        CHILDREN.discard(proc)
        except NameRejected as error:
            terminal = Failed(run_id, 'incompatible', error.message,
                              unsent=not run.sent, permanent=not run.sent)
        except AcpError as error:
            kind: FailureKind = 'auth' if error.code == -32000 else 'incompatible'
            detail = ('Local ACP needs authentication. SKAZ did not try another provider.' if kind == 'auth'
                      else 'The local ACP command refused the protocol request.')
            terminal = Failed(run_id, kind, detail, unsent=not run.sent, permanent=not run.sent)
        except (AcpClosed, OSError, TimeoutError, ValueError):
            terminal = Failed(run_id, 'incompatible', 'The local ACP command did not complete under SKAZ’s '
                              'sandbox. Use a compatible ACP v1 command with HTTP tools.',
                              unsent=not run.sent, permanent=not run.sent)
        finally:
            self._mcp.revoke(run_id)
            self._runs.pop(run_id, None)
        if run.cancelled:
            terminal = Failed(run_id, 'cancelled', 'The answer was stopped.', unsent=not run.sent)
        yield terminal

    @staticmethod
    async def _session(connection: AcpConnection, root: Path, access: McpAccess) -> str:
        hello = await connection.request('initialize', {
            'protocolVersion': PROTOCOL_VERSION,
            'clientCapabilities': {'fs': {'readTextFile': False, 'writeTextFile': False}, 'terminal': False},
            'clientInfo': {'name': 'skaz', 'title': 'SKAZ', 'version': '1'},
        }, timeout=START_SECONDS)
        caps = hello.get('agentCapabilities')
        transport = caps.get('mcpCapabilities') if isinstance(caps, dict) else None
        if hello.get('protocolVersion') != PROTOCOL_VERSION or not isinstance(transport, dict) or (
            transport.get('http') is not True
        ):
            raise NameRejected('This command does not offer ACP v1 with HTTP MCP. No prompt was sent.')
        opened = await connection.request('session/new', {'cwd': str(root), 'mcpServers': [{
            'name': MCP_SERVER_NAME, 'type': 'http', 'url': access.url,
            'headers': [{'name': 'Authorization', 'value': f'Bearer {access.token}'}],
        }]}, timeout=START_SECONDS)
        key = opened.get('sessionId')
        if not isinstance(key, str) or not key or len(key) > 400:
            raise NameRejected('The ACP command did not open a new session. No prompt was sent.')
        return key

    @staticmethod
    async def _prompt(connection: AcpConnection, session_id: str, turn: AgentTurn,
                      run: _Run) -> AsyncIterator[TextDelta]:
        history = seed_history(turn.messages[:-1], turn.history_summary)
        body = '\n\n'.join(part for part in (turn.instructions, history, turn.messages[-1].content) if part)
        permitted = {MCP_TOOL_PREFIX + tool.name for tool in turn.tools or ()}
        known: set[str] = set()
        async def send() -> dict[str, Any]:
            if run.cancelled:
                raise NameRejected('The answer was stopped.')
            run.sent = True
            return await connection.request('session/prompt', {
                'sessionId': session_id, 'prompt': [{'type': 'text', 'text': body}],
            }, timeout=TURN_SECONDS)

        request = asyncio.create_task(send())
        pending: asyncio.Task[tuple[str, dict[str, Any]] | None] | None = None
        try:
            while not request.done() or not connection.notifications.empty():
                if connection.notifications.empty():
                    pending = asyncio.create_task(connection.notifications.get())
                    await asyncio.wait((request, pending), return_when=asyncio.FIRST_COMPLETED)
                    if not pending.done():
                        break
                    event = pending.result()
                    pending = None
                else:
                    event = connection.notifications.get_nowait()
                if event is None:
                    break
                method, params = event
                update = params.get('update')
                if (method != 'session/update' or params.get('sessionId') != session_id
                        or not isinstance(update, dict)):
                    continue
                kind = update.get('sessionUpdate')
                if kind in ('tool_call', 'tool_call_update'):
                    call = str(update.get('toolCallId') or '')
                    if call not in known:
                        if not call or (update.get('name') or update.get('title')) not in permitted:
                            raise NameRejected('The ACP command attempted a tool outside the SKAZ scope.')
                        known.add(call)
                content = update.get('content')
                if (kind == 'agent_message_chunk' and isinstance(content, dict)
                        and content.get('type') == 'text'):
                    text = content.get('text')
                    if isinstance(text, str) and text:
                        yield TextDelta(turn.run_id, text)
            reply = await request
            if reply.get('stopReason') != 'end_turn':
                raise NameRejected('The local ACP command stopped without a completed answer.')
        finally:
            for task in (request, pending):
                if task is not None:
                    task.cancel()
                    with contextlib.suppress(asyncio.CancelledError, Exception):
                        await task
