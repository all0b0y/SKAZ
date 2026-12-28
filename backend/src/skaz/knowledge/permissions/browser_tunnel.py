"""Short-lived loopback CONNECT endpoint for one approved browser destination.

Resolve once and pin numeric destinations. Approved web searches and their results
may use VPN fake IPs. The browser verifies TLS for the original hostname. No interception
of TLS, proxy credentials, external proxy, or forwarding to arbitrary hosts.
"""
from __future__ import annotations

import asyncio
import ipaddress
import logging
import re
from contextlib import suppress
from enum import StrEnum
from types import TracebackType

from ..sources.fetch import fake_ip, public_address, public_name, system_resolver

log = logging.getLogger(__name__)

_TIMEOUT = 30.0
_MAX_CONNECTIONS = 24
_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")


class BrowserFailure(StrEnum):
    DNS = "dns"
    VPN = "vpn"
    PRIVATE = "private"
    UNREACHABLE = "unreachable"
    TIMEOUT = "timeout"
    HUMAN_CHECK = "human_check"

    @property
    def message(self) -> str:
        if self is BrowserFailure.DNS:
            return "Can’t find this site. Check your connection."
        if self is BrowserFailure.VPN:
            return "Your VPN hides the address of this site. SKAZ can’t check that it is public."
        if self is BrowserFailure.PRIVATE:
            return "This site points to a private address. SKAZ didn’t open it."
        if self is BrowserFailure.HUMAN_CHECK:
            return ("The search site asks for a human check. SKAZ doesn’t pass such checks, and searching "
                    "there again won’t help now. Search another site directly, such as Wikipedia.")
        return "The site didn’t answer. Try again."


async def _pipe(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    while data := await reader.read(65536):
        writer.write(data)
        await writer.drain()


class BrowserTunnel:
    """The owning request must keep the context open for the entire browser command."""

    def __init__(self, host: str, *, allow_vpn_fake_ip: bool = False):
        host = host.lower()
        if (len(host) > 253 or not all(_LABEL.fullmatch(s) for s in host.split("."))
                or not public_name(f"https://{host}")):
            raise ValueError("Expected a public DNS name.")
        self._host = host
        self._allow_vpn_fake_ip = allow_vpn_fake_ip
        self.failure: BrowserFailure | None = None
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

    async def _upstream(self) -> tuple[asyncio.StreamReader, asyncio.StreamWriter] | BrowserFailure:
        async with self._lock:
            if self._addresses is None:
                try:
                    raw = await system_resolver(self._host)
                    ips = [ipaddress.ip_address(value) for value in raw]
                except TimeoutError:
                    return BrowserFailure.TIMEOUT
                except (OSError, ValueError):
                    return BrowserFailure.DNS
                if not ips:
                    return BrowserFailure.DNS
                # A VPN answer never makes a private address in the same response acceptable.
                if any(not fake_ip(ip) and (not public_address(ip) or "%" in str(ip)) for ip in ips):
                    return BrowserFailure.PRIVATE
                if not self._allow_vpn_fake_ip and any(fake_ip(ip) for ip in ips):
                    return BrowserFailure.VPN
                self._addresses = tuple(dict.fromkeys(str(ip) for ip in ips))
        failure = BrowserFailure.UNREACHABLE
        for ip in self._addresses:
            try:
                return await asyncio.wait_for(asyncio.open_connection(ip, 443), 4)
            except TimeoutError:
                failure = BrowserFailure.TIMEOUT
            except OSError:
                continue
        return failure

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
                # The desktop aborts navigation after 28s. Allow time for a reply before that.
                try:
                    async with asyncio.timeout(24):
                        result = await self._upstream()
                except TimeoutError:
                    result = BrowserFailure.TIMEOUT
                if isinstance(result, BrowserFailure):
                    if self.failure is None:
                        self.failure = result
                        log.warning("%s", result.value)
                    writer.write(b"HTTP/1.1 502 Bad Gateway\r\n"
                                 b"Connection: close\r\nContent-Length: 0\r\n\r\n")
                    await writer.drain()
                    return
                remote, upstream = result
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
