"""Bounded, temporary originals. Model output never carries file capabilities."""
from __future__ import annotations

import base64
import json
import threading
import time
from typing import Any

from ..agents.tools import DEFAULT_MAX_OUTPUT_BYTES, render, size
from ..errors import NameRejected, NotFound
from ..ids import new_id
from .portions import fitting

MAX_BYTES = 32 * 1024 * 1024
TTL_SECONDS = 15 * 60


class ChatResults:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._files: dict[str, tuple[str, str, float, str, bytes, bool]] = {}

    def _expire(self, now: float) -> None:
        for ident, (_, _, expires, _, _, _) in list(self._files.items()):
            if expires <= now:
                del self._files[ident]

    def forget(self, chat: str) -> None:
        with self._lock:
            for ident, item in list(self._files.items()):
                if item[0] == chat:
                    del self._files[ident]

    def available(self, chat: str, record: str, ident: str) -> bool:
        with self._lock:
            self._expire(time.time())
            item = self._files.get(ident)
            return item is not None and item[:2] == (chat, record)

    def save(self, chat: str, record: str, name: str, mime: str, data: bytes) -> dict[str, Any]:
        with self._lock:
            return self._save(chat, record, name, mime, data)

    def _save(self, chat: str, record: str, name: str, mime: str, data: bytes, *,
              pageable: bool = False) -> dict[str, Any]:
        if len(data) > MAX_BYTES:
            raise NameRejected("The result is too large to store.")
        now = time.time()
        self._expire(now)
        while self._files and (len(self._files) >= 256 or
                               sum(len(entry[4]) for entry in self._files.values()) + len(data) > MAX_BYTES):
            del self._files[next(iter(self._files))]
        ident = new_id("file")
        expires = now + TTL_SECONDS
        self._files[ident] = chat, record, expires, name, data, pageable
        return {"id": ident, "name": name, "mime": mime, "size": len(data), "expiresAt": int(expires * 1000)}

    def read(self, chat: str, record: str, ident: str, *, metadata: bool = False) -> dict[str, Any]:
        with self._lock:
            if not self.available(chat, record, ident):
                raise NotFound("The original file is no longer available.")
            item = self._files[ident]
        result = {"name": item[3], "size": len(item[4])}
        if not metadata:
            result["data"] = base64.b64encode(item[4]).decode()
        return result

    def shorten(self, chat: str, record: str, payload: dict[str, Any],
                files: list[dict[str, Any]]) -> dict[str, Any]:
        """Keep one shared original for the user and the agent. Allow room for a replay notice."""
        if size(render("skaz_mcp_call", payload)) <= DEFAULT_MAX_OUTPUT_BYTES - 256:
            return payload
        content = payload["content"]
        plain = (len(content) == 1 and content[0].get("type") == "text"
                 and isinstance(content[0].get("text"), str) and "structuredContent" not in payload)
        text = content[0]["text"] if plain else json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        name, mime = ("result.txt", "text/plain") if plain else ("result.json", "application/json")
        with self._lock:
            saved = self._save(chat, record, name, mime, text.encode(), pageable=True)
        files.append({**saved, "truncated": True})
        return _part(text, 0, saved["id"])

    def page(self, chat: str, ident: str, offset: int) -> dict[str, Any]:
        with self._lock:
            self._expire(time.time())
            item = self._files.get(ident)
            if not item or not item[5] or item[0] != chat:
                raise NotFound("This result is unavailable in this chat.")
        text = item[4].decode()
        if offset >= len(text):
            raise NameRejected("The result has no text at this offset.")
        return _part(text, offset)


def _part(text: str, offset: int, first: str | None = None) -> dict[str, Any]:
    tool = "skaz_mcp_call" if first else "skaz_mcp_list"
    limit = DEFAULT_MAX_OUTPUT_BYTES - (256 if first else 0)

    def chunk(count: int) -> dict[str, Any]:
        end = offset + count
        part = text[offset:end]
        return {"status": "ok", "next_offset": end if end < len(text) else None,
                **({"completed": True, "truncated": True, "result_id": first, "result_excerpt": part}
                   if first else {"text": part})}

    take = fitting(min(len(text) - offset, limit), lambda n: size(render(tool, chunk(n))) <= limit)
    return chunk(take)
