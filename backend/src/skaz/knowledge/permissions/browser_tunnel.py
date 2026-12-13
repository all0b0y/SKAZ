"""Short-lived loopback CONNECT endpoint for one approved browser destination.

Resolve once per session and connect only to checked public numeric addresses. The
browser still performs TLS verification against the actual site. No interception
of TLS, proxy credentials, external proxy, or forwarding to arbitrary hosts.
"""
from __future__ import annotations

import asyncio
import ipaddress
import re
from contextlib import suppress
from types import TracebackType

from ..sources.fetch import public_address, public_name, system_resolver

_TIMEOUT = 30.0
_MAX_CONNECTIONS = 24
_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")


async def _pipe(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    while data := await reader.read(65536):
        writer.write(data)
        await writer.drain()


class BrowserTunnel:
    """The owning request must keep the context open for the entire browser command."""

    def __init__(self, host: str):
        host = host.lower()
        if (len(host) > 253 or not all(_LABEL.fullmatch(s) for s in host.split("."))
                or not public_name(f"https://{host}")):
            raise ValueError("Expected a public DNS name.")
        self._host = host
        self._tasks: set[asyncio.Task[None]] = set()
        self._deadline = 0.0
        self._port = 0
        self._server: asyncio.Server | None = None
        self._lock = asyncio.Lock()
        self._addresses: tuple[str, ...] | None = None

    @property
    def port(self) -> int:
        if not self._server or not self._server.is_serving():
            raise RuntimeError("Browser tunnel is closed.")
        return self._port

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    async def __aenter__(self) -> BrowserTunnel:
        if self._server is not None:
            raise RuntimeError("Browser tunnel already used.")
        self._server = await asyncio.start_server(self._accept, "127.0.0.1", 0, limit=16384)
        self._port = self._server.sockets[0].getsockname()[1]
        loop = asyncio.get_running_loop()
        self._deadline = loop.time() + _TIMEOUT
        self._timer = loop.call_at(self._deadline, self._server.close)
        return self

    async def __aexit__(self, exc_type: type[BaseException] | None, exc: BaseException | None,
                        tb: TracebackType | None) -> None:
        assert self._server is not None
        self._timer.cancel()
        self._server.close()
        tasks = list(self._tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        # Windows Proactor can lose its final transport notification after a peer reset.
        # The listener is already closed and all forwarding tasks are cancelled.
        with suppress(TimeoutError):
            await asyncio.wait_for(self._server.wait_closed(), 1)

    async def _upstream(self) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
        async with self._lock:
            if self._addresses is None:
                raw = await system_resolver(self._host)
                ips = [ipaddress.ip_address(value) for value in raw]
                if any(not public_address(ip) or ip.is_multicast or "%" in str(ip) for ip in ips):
                    raise ConnectionError("Non-public browser destination.")
                self._addresses = tuple(dict.fromkeys(str(ip) for ip in ips))
        for ip in self._addresses:
            with suppress(OSError):
                return await asyncio.wait_for(asyncio.open_connection(ip, 443), 4)
        raise ConnectionError("No public address available.")

    def _accept(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        if not self._server or not self._server.is_serving() or len(self._tasks) >= _MAX_CONNECTIONS:
            writer.close()
            return
        task = asyncio.create_task(self._tunnel(reader, writer))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        # Also close a client if the owning request is cancelled before _tunnel starts.
        task.add_done_callback(lambda _: writer.close())

    async def _tunnel(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        upstream = None
        pipes: list[asyncio.Task[None]] = []
        try:
            async with asyncio.timeout_at(self._deadline):
                async with asyncio.timeout(3.0):
                    header = await reader.readuntil(b"\r\n\r\n")
                method, target, protocol = header.split(b"\r\n", 1)[0].decode("ascii").split(" ")
                if (method != "CONNECT" or target.lower() != f"{self._host}:443"
                        or protocol not in ("HTTP/1.0", "HTTP/1.1")):
                    writer.write(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
                    await writer.drain()
                    return
                remote, upstream = await self._upstream()
                writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                await writer.drain()
                pipes = [asyncio.create_task(_pipe(reader, upstream)),
                         asyncio.create_task(_pipe(remote, writer))]
                await asyncio.wait(pipes, return_when=asyncio.FIRST_COMPLETED)
        except (OSError, ValueError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
            pass
        finally:
            writer.close()
            if upstream:
                upstream.close()
            for pipe in pipes:
                pipe.cancel()
            await asyncio.gather(*pipes, return_exceptions=True)
