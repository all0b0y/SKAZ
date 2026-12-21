"""Bounded, temporary originals. Model output never carries file capabilities."""
from __future__ import annotations

import base64
import threading
import time
from typing import Any

from ..errors import NotFound
from ..ids import new_id

MAX_BYTES = 32 * 1024 * 1024
TTL_SECONDS = 15 * 60


class ChatResults:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._files: dict[str, tuple[str, str, float, str, bytes]] = {}

    def _expire(self, now: float) -> None:
        for ident, (_, _, expires, _, _) in list(self._files.items()):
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

    def _save(self, chat: str, record: str, name: str, mime: str, data: bytes) -> dict[str, Any]:
        now = time.time()
        self._expire(now)
        while self._files and (len(self._files) >= 256 or
                               sum(len(entry[4]) for entry in self._files.values()) + len(data) > MAX_BYTES):
            del self._files[next(iter(self._files))]
        ident = new_id("file")
        expires = now + TTL_SECONDS
        self._files[ident] = chat, record, expires, name, data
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
