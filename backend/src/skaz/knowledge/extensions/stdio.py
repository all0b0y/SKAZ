"""MCP over newline-delimited JSON for a launcher explicitly approved in Settings."""

from __future__ import annotations

import asyncio
import json
import os
import re
import shlex
import shutil
import signal
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

import httpx

from ..errors import NameRejected
from .transport import MAX_PACKET, BeforeSend, Packet, Submission, Transport

_NAME = r"[a-zA-Z0-9][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*"
#: A package that is already on this computer, and one that has to be downloaded first.
START_S, FIRST_START_S = 35, 120
_VERSION = r"[0-9A-Za-z][0-9A-Za-z.+-]*"
_NPM = re.compile(rf"(?:@{_NAME}/)?{_NAME}(?:@{_VERSION})?")
_PYPI = re.compile(rf"{_NAME}(?:\[[\w,-]+\])?(?:(?:==|@){_VERSION})?")
_FROM = re.compile(rf"(?:{_PYPI.pattern}|git\+https://github\.com/{_NAME}/{_NAME}(?:\.git)?(?:@{_VERSION})?)")
#: Names a program itself listens to. A page must not reach them through "settings".
_RESERVED = re.compile(
    r"(?:PATH|HOME|USER|SHELL|TMPDIR|TEMP|TMP|NODE_.*|NPM_.*|npm_.*|PYTHON.*|UV_.*|PIP_.*|LD_.*|DYLD_.*|"
    r"SKAZ_.*|BASH_.*|ENV|IFS|.*_PROXY|.*_proxy|SSL_.*|SystemRoot|USERPROFILE|LOCALAPPDATA)")
_VARIABLE = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,99}")


def _split(command: str) -> tuple[str, list[str], str, list[str]]:
    """Launcher, its options, the package and the package's own arguments."""
    try:
        parts = shlex.split(command)
    except ValueError as error:
        raise NameRejected("The command has an unclosed quote.") from error
    if (len(command) > 2000 or len(parts) < 2 or len(parts) > 40 or parts[0] not in ("npx", "uvx")
            or any(not part.isprintable() or len(part) > 500 for part in parts)):
        raise NameRejected("Enter npx or uvx followed by a package name and its options.")
    launcher, *rest = parts
    options: list[str] = []
    while rest and rest[0].startswith("-"):
        if launcher == "npx" and rest[0] in ("-y", "--yes"):
            rest.pop(0)
        elif launcher == "uvx" and rest[0] == "--from" and len(rest) > 1 and _FROM.fullmatch(rest[1]):
            options, rest = rest[:2], rest[2:]
        else:
            raise NameRejected("SKAZ cannot start a package with this launcher option.")
    if not rest or not (_NPM if launcher == "npx" else _PYPI).fullmatch(rest[0]):
        raise NameRejected("Enter npx or uvx followed by a package name and its options.")
    return launcher, options, rest[0], rest[1:]


def command_line(command: str) -> str:
    """One spelling per command, so that the same server is not added twice."""
    launcher, options, package, arguments = _split(command)
    return shlex.join([launcher, *options, package, *arguments])


def package_of(command: str) -> str:
    """The package that will be downloaded and started."""
    _, options, package, _ = _split(command)
    return options[1] if options else package


def allowed_variable(name: str) -> bool:
    return _VARIABLE.fullmatch(name) is not None and _RESERVED.fullmatch(name) is None


def argv(command: str) -> list[str]:
    """The program to start. There is no shell, so nothing inside an argument is ever interpreted."""
    launcher, options, package, arguments = _split(command)
    executable = shutil.which(launcher)
    if not executable or not os.path.isabs(executable):
        raise NameRejected(f"{launcher} is not installed on this computer.")
    if launcher == "uvx":
        if os.name == "nt" and not executable.lower().endswith(".exe"):
            raise NameRejected("Could not locate a native uvx executable.")
        return [executable, *options, package, *arguments]
    if os.name == "nt":
        folder = Path(executable).parent
        node = folder / "node.exe"
        script = folder / "node_modules/npm/bin/npx-cli.js"
        if not node.is_file() or not script.is_file():
            raise NameRejected("Could not locate the local Node.js installation.")
        return [str(node), str(script), "--yes", package, *arguments]
    return [executable, "--yes", package, *arguments]


class Stdio(Transport):
    def __init__(self, process: asyncio.subprocess.Process) -> None:
        super().__init__()
        self.process = process

    async def request(
        self, url: str, *, payload: dict[str, Any] | None = None, headers: dict[str, str] | None = None,
        discover: bool = False, end_session: bool = False, limit: int = MAX_PACKET,
        before_send: BeforeSend | None = None, submission: Submission | None = None,
    ) -> Packet:
        reader, writer = self.process.stdout, self.process.stdin
        if not reader or not writer or not payload:
            raise NameRejected("The local MCP server closed the connection.")
        if before_send:
            before_send()
        writer.write(json.dumps(payload, separators=(",", ":")).encode() + b"\n")
        if submission:
            submission.sent = True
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
async def server(command: str, settings: dict[str, str] | None = None, *,
                 first: bool = False) -> AsyncIterator[Stdio]:
    """``first``: the package may still have to be downloaded."""
    # Never pass the backend bearer or provider credentials to a child.
    env = {key: os.environ[key] for key in (
        "PATH", "HOME", "LANG", "TMP", "TEMP", "TMPDIR", "SystemRoot", "USERPROFILE", "LOCALAPPDATA",
    ) if key in os.environ}
    env.update({key: value for key, value in (settings or {}).items() if allowed_variable(key)})
    args = argv(command)
    try:
        with TemporaryDirectory(prefix="skaz-mcp-") as folder:
            process = await asyncio.create_subprocess_exec(
                *args, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL, env=env, cwd=folder,
                start_new_session=os.name == "posix", limit=MAX_PACKET,
            )
            try:
                async with asyncio.timeout(FIRST_START_S if first else START_S):
                    yield Stdio(process)
            finally:
                await _stop(process)
    except (OSError, ValueError, TimeoutError) as error:
        raise NameRejected("Could not run the local MCP server. Check the package and try again.") from error
