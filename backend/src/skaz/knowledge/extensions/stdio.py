"""MCP over newline-delimited JSON for a launcher explicitly approved in Settings."""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import signal
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

import httpx

from ..errors import NameRejected
from .transport import MAX_PACKET, BeforeSend, Packet, Transport

_NAME = r"[a-zA-Z0-9][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*"
_PACKAGE = re.compile(rf"(?:npx (?:@{_NAME}/)?{_NAME}(?:@\d+\.\d+\.\d+)?|uvx {_NAME}(?:==\d+\.\d+\.\d+)?)")


def argv(command: str) -> list[str]:
    """Only a package (optionally pinned), never switches, paths, shell or arbitrary arguments."""
    if len(command) > 240 or not _PACKAGE.fullmatch(command):
        raise NameRejected("Enter npx or uvx followed by one package name.")
    launcher, package = command.split(" ")
    executable = shutil.which(launcher)
    if not executable or not os.path.isabs(executable):
        raise NameRejected(f"{launcher} is not installed on this computer.")
    if launcher == "uvx":
        if os.name == "nt" and not executable.lower().endswith(".exe"):
            raise NameRejected("Could not locate a native uvx executable.")
        return [executable, package]
    if os.name == "nt":
        folder = Path(executable).parent
        node = folder / "node.exe"
        script = folder / "node_modules/npm/bin/npx-cli.js"
        if not node.is_file() or not script.is_file():
            raise NameRejected("Could not locate the local Node.js installation.")
        return [str(node), str(script), "--yes", package]
    return [executable, "--yes", package]


class Stdio(Transport):
    def __init__(self, process: asyncio.subprocess.Process) -> None:
        super().__init__()
        self.process = process

    async def request(
        self, url: str, *, payload: dict[str, Any] | None = None, headers: dict[str, str] | None = None,
        discover: bool = False, end_session: bool = False, limit: int = MAX_PACKET,
        before_send: BeforeSend | None = None,
    ) -> Packet:
        reader, writer = self.process.stdout, self.process.stdin
        if not reader or not writer or not payload:
            raise NameRejected("The local MCP server closed the connection.")
        if before_send:
            before_send()
        writer.write(json.dumps(payload, separators=(",", ":")).encode() + b"\n")
        await writer.drain()
        if "id" not in payload:
            return Packet(url, httpx.Headers(), b"")
        # Bound the entire response, including interleaved notifications.
        while limit > 0:
            line = await reader.readline()
            limit -= len(line)
            if not line or limit < 0:
                break
            message = json.loads(line)
            if isinstance(message, dict) and "method" in message and "id" not in message:
                continue
            return Packet(url, httpx.Headers(), line)
        raise NameRejected("The local MCP server did not send a complete response within the limit.")


async def _stop(process: asyncio.subprocess.Process) -> None:
    if process.stdin:
        process.stdin.close()
    with suppress(TimeoutError):
        await asyncio.wait_for(process.wait(), 0.5)
    with suppress(ProcessLookupError):
        if os.name == "posix":
            os.killpg(process.pid, signal.SIGKILL)
        elif process.returncode is None:
            process.kill()
    await process.wait()


@asynccontextmanager
async def server(command: str) -> AsyncIterator[Stdio]:
    # Never pass the backend bearer or provider credentials to a child.
    env = {key: os.environ[key] for key in (
        "PATH", "HOME", "LANG", "TMP", "TEMP", "TMPDIR", "SystemRoot", "USERPROFILE", "LOCALAPPDATA",
    ) if key in os.environ}
    args = argv(command)
    try:
        with TemporaryDirectory(prefix="skaz-mcp-") as folder:
            process = await asyncio.create_subprocess_exec(
                *args, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL, env=env, cwd=folder,
                start_new_session=os.name == "posix", limit=MAX_PACKET,
            )
            try:
                async with asyncio.timeout(35):
                    yield Stdio(process)
            finally:
                await _stop(process)
    except (OSError, ValueError, TimeoutError) as error:
        raise NameRejected("Could not run the local MCP server. Check the package and try again.") from error
