"""The browser proxy is bound to one exact host and request. No real websites in these checks."""
from __future__ import annotations

import asyncio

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
            assert await asyncio.wait_for(reader.read(), 2) == b""
        finally:
            writer.close()
            await writer.wait_closed()
    assert calls == []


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
