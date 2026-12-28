"""A renderer or a replacement service on a recycled port cannot receive a browser command."""
from __future__ import annotations

import asyncio
import hmac
import json
import os
import secrets
from unittest.mock import AsyncMock

import pytest

from skaz.browser_bridge import BrowserBridge, BrowserUnavailable
from skaz.config import AppConfig

ENV = "SKAZ_BROWSER_BRIDGE"


def test_only_the_backend_config_consumes_the_browser_secret(monkeypatch: pytest.MonkeyPatch) -> None:
    key = secrets.token_hex(32)
    monkeypatch.setenv("SKAZ_TOKEN", "backend")
    monkeypatch.setenv(ENV, "32123:" + key)
    config = AppConfig.from_env(7000)
    assert config.browser_bridge is not None and key not in repr(config)
    assert ENV not in os.environ and BrowserBridge.from_environment() is None


@pytest.mark.parametrize("value", ["unavailable", "", "65536:" + "a" * 64, "32123:invalid"])
async def test_desktop_outage_keeps_browser_mode(monkeypatch: pytest.MonkeyPatch, value: str) -> None:
    monkeypatch.setenv("SKAZ_TOKEN", "backend")
    monkeypatch.setenv(ENV, value)
    connect = AsyncMock()
    monkeypatch.setattr(asyncio, "open_connection", connect)
    bridge = AppConfig.from_env(7000).browser_bridge
    assert bridge is not None and ENV not in os.environ
    with pytest.raises(BrowserUnavailable):
        await bridge.request({"query": "private"})
    connect.assert_not_called()


async def test_recycled_port_receives_only_a_nonce() -> None:
    received = asyncio.get_running_loop().create_future()

    async def other_service(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        writer.write(bytes(64))
        await writer.drain()
        received.set_result(await reader.read())
        writer.close()

    async with await asyncio.start_server(other_service, "127.0.0.1", 0) as server:
        bridge = BrowserBridge(server.sockets[0].getsockname()[1], secrets.token_bytes(32))
        with pytest.raises(BrowserUnavailable) as error:
            await bridge.request({"query": "PRIVATE"})
        assert "PRIVATE" not in str(error.value)
        assert len(await asyncio.wait_for(received, 1)) == 32


@pytest.mark.parametrize("mode", ["valid", "bad_mac", "oversized", "cancel"])
async def test_browser_response_and_cancellation(mode: str) -> None:
    key = secrets.token_bytes(32)
    sent, closed = asyncio.Event(), asyncio.Event()

    async def respond(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        hello = await reader.readexactly(32)
        nonce = secrets.token_bytes(32)

        def mac(value: bytes, data: bytes = b"") -> bytes:
            return hmac.digest(key, value + hello + nonce + data, "sha256")

        try:
            writer.write(nonce + mac(b"hello"))
            await writer.drain()
            size = int.from_bytes(await reader.readexactly(4))
            signature = await reader.readexactly(32)
            body = await reader.readexactly(size)
            assert signature == mac(b"request", body) and json.loads(body) == {"query": "Документ"}
            if mode != "cancel":
                reply = b'{"ok":true}'
                length = 128 * 1024 + 1 if mode == "oversized" else len(reply)
                tag = bytes(32) if mode == "bad_mac" else mac(b"reply", reply)
                writer.write(length.to_bytes(4) + tag + reply)
                await writer.drain()
            sent.set()
            assert not await reader.read()
            closed.set()
        finally:
            writer.close()

    async with await asyncio.start_server(respond, "127.0.0.1", 0) as server:
        bridge = BrowserBridge(server.sockets[0].getsockname()[1], key)
        task = asyncio.create_task(bridge.request({"query": "Документ"}))
        await asyncio.wait_for(sent.wait(), 3)
        if mode == "cancel":
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        elif mode == "valid":
            assert await task == {"ok": True}
        else:
            with pytest.raises(BrowserUnavailable):
                await task
        await asyncio.wait_for(closed.wait(), 3)
