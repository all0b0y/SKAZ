"""The browser proxy is bound to one exact host and request. No real websites in these checks."""
from __future__ import annotations

import asyncio
import socket

import pytest

from skaz.knowledge.permissions import browser_tunnel as bt

Stream = tuple[asyncio.StreamReader, asyncio.StreamWriter]
_connect = asyncio.open_connection
CONNECT = "CONNECT docs.python.org:443 HTTP/1.1"


async def send(port: int, command: str = CONNECT) -> Stream:
    reader, writer = await _connect("127.0.0.1", port)
    writer.write((command + "\r\nHost: docs.python.org:443\r\n\r\n").encode("ascii"))
    await writer.drain()
    return reader, writer


@pytest.mark.parametrize("host", [
    "", "127.0.0.1", "::1", "localhost", "printer.local", "secret.invalid:8080", "user@example.org",
    "site.example/a", "example.org%2Fexample.net", "foo.bar\r\nCONNECT", "0x7f.0x1",
])
def test_invalid_destinations(host: str) -> None:
    with pytest.raises(ValueError):
        bt.BrowserTunnel(host)


@pytest.mark.parametrize("command", [
    "GET https://docs.python.org/ HTTP/1.1", "CONNECT docs.python.org:80 HTTP/1.1",
    "CONNECT docs.python.org:8443 HTTP/1.1", "CONNECT foo.docs.python.org:443 HTTP/1.1",
    "CONNECT docs.python.org@outside.org:443 HTTP/1.1", "CONNECT 127.0.0.1:443 HTTP/1.1",
])
async def test_nothing_outside_selected_site_is_resolved(
    monkeypatch: pytest.MonkeyPatch, command: str,
) -> None:
    calls: list[str] = []

    async def resolve(host: str) -> list[str]:
        calls.append(host)
        return []

    monkeypatch.setattr(bt, "system_resolver", resolve)
    async with bt.BrowserTunnel("docs.python.org") as tunnel:
        assert tunnel.url == f"http://127.0.0.1:{tunnel.port}"
        reader, writer = await send(tunnel.port, command)
        try:
            assert (await asyncio.wait_for(reader.read(), 2)).startswith(b"HTTP/1.1 403")
        finally:
            writer.close()
            await writer.wait_closed()
    assert calls == []


@pytest.mark.parametrize("answers", [
    ["127.0.0.1"], ["8.8.8.8", "10.1.2.3"], ["::1"], ["ff02::1"], ["192.168.10.1"], ["198.18.0.1"], [],
])
async def test_block_nonpublic_or_mixed_dns(monkeypatch: pytest.MonkeyPatch, answers: list[str]) -> None:
    calls: list[str] = []

    async def resolve(host: str) -> list[str]:
        return answers

    async def dial(ip: str, port: int) -> Stream:
        calls.append(ip)
        raise ConnectionError()

    monkeypatch.setattr(bt, "system_resolver", resolve)
    monkeypatch.setattr(asyncio, "open_connection", dial)
    async with bt.BrowserTunnel("docs.python.org") as tunnel:
        reader, writer = await send(tunnel.port)
        try:
            assert (await asyncio.wait_for(reader.read(), 2)).startswith(b"HTTP/1.1 502 ")
        finally:
            writer.close()
            await writer.wait_closed()
    assert calls == []


@pytest.mark.parametrize(("failure", "message"), [
    ("dns", "Can’t find this site. Check your connection."),
    ("vpn", "Your VPN hides the address of this site. SKAZ can’t check that it is public."),
    ("private", "This site points to a private address. SKAZ didn’t open it."),
    ("unreachable", "The site didn’t answer. Try again."),
    ("timeout", "The site didn’t answer. Try again."),
])
async def test_connect_failure_is_safe_and_explained(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, failure: str, message: str,
) -> None:
    async def resolve(host: str) -> list[str]:
        if failure == "dns":
            raise socket.gaierror("upstream details")
        if failure == "vpn":
            return ["198.19.1.2"]
        if failure == "private":
            return ["8.8.8.8", "192.168.10.1"]
        return ["8.8.8.8"]

    async def dial(ip: str, port: int) -> Stream:
        assert failure in ("timeout", "unreachable")
        if failure == "timeout":
            raise TimeoutError("upstream details")
        raise ConnectionRefusedError("upstream details")

    monkeypatch.setattr(bt, "system_resolver", resolve)
    monkeypatch.setattr(asyncio, "open_connection", dial)
    async with bt.BrowserTunnel("docs.python.org") as tunnel:
        reader, writer = await send(tunnel.port)
        try:
            reply = await asyncio.wait_for(reader.read(), 2)
        finally:
            writer.close()
            await writer.wait_closed()
    assert reply == b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    assert tunnel.failure and tunnel.failure.value == failure
    assert tunnel.failure.message == message
    assert [r.getMessage() for r in caplog.records if r.name == bt.__name__] == [failure]


async def test_pin_address_and_close_open_tunnels(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[str] = []
    dials: list[tuple[str, int]] = []

    async def resolve(host: str) -> list[str]:
        seen.append(host)
        return ["8.8.8.8"] if len(seen) == 1 else ["127.0.0.1"]

    async def echo(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            while data := await reader.read(100):
                writer.write(data)
                await writer.drain()
        finally:
            writer.close()

    async def dial(ip: str, port: int) -> Stream:
        dials.append((ip, port))
        return await _connect("127.0.0.1", upstream.sockets[0].getsockname()[1])

    monkeypatch.setattr(bt, "system_resolver", resolve)
    monkeypatch.setattr(asyncio, "open_connection", dial)
    streams: list[Stream] = []
    try:
        async with await asyncio.start_server(echo, "127.0.0.1", 0) as upstream:
            async with bt.BrowserTunnel("docs.python.org") as tunnel:
                port = tunnel.port
                for _i in range(2):
                    reader, writer = await send(port)
                    streams.append((reader, writer))
                    header = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 2)
                    assert header.startswith(b"HTTP/1.1 200")
                    writer.write(b"xyz")
                    assert await asyncio.wait_for(reader.readexactly(3), 2) == b"xyz"
            for reader, _writer in streams:
                assert await asyncio.wait_for(reader.read(), 2) == b""
            assert seen == ["docs.python.org"]
            assert dials == [("8.8.8.8", 443)] * 2
            with pytest.raises(RuntimeError):
                _ = tunnel.port
            with pytest.raises(OSError):
                await _connect("127.0.0.1", port)
    finally:
        for _reader, writer in streams:
            writer.close()
            await writer.wait_closed()


async def test_tunnel_deadline(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(bt, "_TIMEOUT", 0.2)
    async with bt.BrowserTunnel("docs.python.org") as tunnel:
        reader, writer = await _connect("127.0.0.1", tunnel.port)
        try:
            assert await asyncio.wait_for(reader.read(), 2) == b""
            with pytest.raises(RuntimeError):
                _ = tunnel.port
        finally:
            writer.close()
            await writer.wait_closed()
