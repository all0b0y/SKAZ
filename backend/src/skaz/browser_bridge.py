"""Private desktop browser transport. There is no HTTP endpoint or renderer capability.

One bounded exchange per socket. The desktop proves possession of the launch key before
receiving any page data. Fresh nonces bind each authenticated frame to this connection.
Closing a socket on cancellation also stops the corresponding browser operation.
"""
from __future__ import annotations

import asyncio
import hmac
import json
import os
import re
import secrets
from contextlib import suppress
from typing import Any

_ENV = "SKAZ_BROWSER_BRIDGE"
_MAX_REQUEST = 32 * 1024
_MAX_RESPONSE = 128 * 1024
_ERROR = "The desktop browser is unavailable."


class BrowserUnavailable(Exception):
    """The session ended or the browser could not complete this request."""


class BrowserBridge:
    def __init__(self, port: int | None, key: bytes) -> None:
        self._port = port
        self._key = key

    @property
    def available(self) -> bool:
        """Whether the desktop supplied a usable endpoint at startup."""
        return self._port is not None

    @classmethod
    def from_environment(cls) -> BrowserBridge | None:
        # Consume before any media process, agent or other subprocess can inherit the key.
        value = os.environ.pop(_ENV, None)
        if value is None:
            return None
        match = re.fullmatch(r"([1-9][0-9]{0,4}):([0-9a-f]{64})", value)
        if not match or int(match[1]) > 65535:
            # Desktop sent 'unavailable' or a malformed endpoint. Preserve browser-only routing.
            return cls(None, b"")
        return cls(int(match[1]), bytes.fromhex(match[2]))

    async def request(self, payload: dict[str, Any]) -> dict[str, Any]:
        if self._port is None:
            raise BrowserUnavailable(_ERROR)
        try:
            body = json.dumps(payload, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
            if len(body) > _MAX_REQUEST:
                raise BrowserUnavailable("Browser request too large.")
            async with asyncio.timeout(35):
                reader, writer = await asyncio.open_connection("127.0.0.1", self._port)
                try:
                    return await self._exchange(reader, writer, body)
                finally:
                    writer.close()
                    with suppress(OSError):
                        await writer.wait_closed()
        except (OSError, EOFError, TypeError, ValueError, RecursionError):
            raise BrowserUnavailable(_ERROR) from None

    async def _exchange(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter,
                        body: bytes) -> dict[str, Any]:
        client = secrets.token_bytes(32)
        writer.write(client)
        await writer.drain()
        greeting = await reader.readexactly(64)
        nonces = client + greeting[:32]

        def sign(role: bytes, content: bytes = b"") -> bytes:
            return hmac.digest(self._key, role + nonces + content, "sha256")

        if not hmac.compare_digest(greeting[32:], sign(b"hello")):
            raise BrowserUnavailable(_ERROR)
        writer.write(len(body).to_bytes(4) + sign(b"request", body) + body)
        await writer.drain()
        header = await reader.readexactly(36)
        length = int.from_bytes(header[:4])
        if not 0 < length <= _MAX_RESPONSE:
            raise BrowserUnavailable(_ERROR)
        raw = await reader.readexactly(length)
        if not hmac.compare_digest(header[4:], sign(b"reply", raw)):
            raise BrowserUnavailable(_ERROR)
        result = json.loads(raw)
        if not isinstance(result, dict):
            raise BrowserUnavailable(_ERROR)
        return result
