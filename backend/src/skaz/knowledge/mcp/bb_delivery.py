"""Volatile receipts for context already delivered to this particular agent.

A draft carries digests only. Publish changes after the dispatch transaction commits.
An unknown receipt, eviction or process restart always errs towards resending.
"""
from __future__ import annotations

import hashlib
import threading
from collections import OrderedDict
from dataclasses import dataclass, field

from ..memory.recall import AGAIN_AFTER
from .bb_models import BbCompose

_KEPT_CHATS = 256
_KEPT_DRAFTS = 512


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


@dataclass
class Delivery:
    known: dict[str, str] = field(default_factory=dict)
    refresh: bool = True
    changes: dict[str, str] = field(default_factory=dict)

    def block(self, name: str, text: str, *, same: str = "", empty: str = "") -> str:
        """Decide once per block. The caller can still discard a block that does not fit."""
        if not text and (not empty or not self.known.get(name)):
            return ""
        digest = _digest(text) if text else ""
        if not self.refresh and self.known.get(name) == digest:
            return same
        self.changes[name] = digest
        return text or empty

    def memory_line(self, line: str) -> bool:
        return bool(self.block("memory/" + _digest(line), line))

    def omit(self, name: str) -> None:
        for key in tuple(self.changes):
            if key == name or key.startswith(name + "/"):
                del self.changes[key]

    def invalidate_memory(self) -> None:
        self.omit("memory")
        _forget_memory(self.known)


def _forget_memory(sent: dict[str, str]) -> None:
    for name in tuple(sent):
        if name.startswith("memory/"):
            del sent[name]


@dataclass
class _History:
    thread: str
    sent: dict[str, str] = field(default_factory=dict)
    count: int = 0
    latest: str = ""
    setup_read: bool = False
    before: Delivery | None = None


class Deliveries:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._chats: OrderedDict[str, _History] = OrderedDict()
        self._pending: OrderedDict[tuple[str, str], Delivery] = OrderedDict()

    def setup_read(self, chat: str, *, mark: bool = False) -> bool:
        with self._lock:
            history = self._chats.get(chat)
            if not history:
                return False
            history.setup_read |= mark
            return history.setup_read

    def begin(self, request: BbCompose) -> Delivery:
        if not request.request_id or request.plan_change:
            return Delivery()
        with self._lock:
            chat = request.chat_id
            history = self._chats.get(chat)
            key = chat, request.request_id.lower()
            if not history or history.thread != request.thread_id or request.context_reset:
                # Older drafts cannot vouch for anything in a fresh context.
                self._clear(chat)
                self._chats[chat] = history = _History(request.thread_id)
            self._chats.move_to_end(chat)
            if len(self._chats) > _KEPT_CHATS:
                self._clear(next(iter(self._chats)))
            previous = history.before if history.latest == key[1] else self._pending.get(key)
            if previous:
                return Delivery(previous.known, previous.refresh)
            return Delivery(history.sent.copy(), history.count % AGAIN_AFTER == 0)

    def release(self, chat: str, thread: str, message: str) -> Delivery:
        """Start a fresh memory decision, keeping only the non-memory parts fitted during compose."""
        with self._lock:
            draft = self._pending.get((chat, message.lower()))
            history = self._chats.get(chat)
            if history is None or history.thread != thread:
                return Delivery()
            result = Delivery(history.sent.copy(), history.count % AGAIN_AFTER == 0,
                              draft.changes.copy() if draft else {})
            result.omit("memory")
            return result

    def stage(self, chat: str, message: str, delivery: Delivery) -> None:
        with self._lock:
            key = chat, message.lower()
            self._pending[key] = delivery
            self._pending.move_to_end(key)
            if len(self._pending) > _KEPT_DRAFTS:
                self._pending.popitem(last=False)

    def dispatched(self, chat: str, message: str) -> None:
        with self._lock:
            key = chat, message.lower()
            draft = self._pending.pop(key, None)
            history = self._chats.get(chat)
            if not history or history.latest == key[1]:
                return
            if not draft:
                self._clear(chat)
                return
            if draft.refresh:
                history.sent.clear()
            history.sent.update(draft.changes)
            history.latest = key[1]
            history.before = draft
            history.count += 1

    def forget(self, chat: str, message: str | None = None) -> None:
        with self._lock:
            if message:
                self._pending.pop((chat, message.lower()), None)
            else:
                self._clear(chat)

    def invalidate_memory(self) -> None:
        """Never infer that a new permission epoch has already received these facts."""
        with self._lock:
            for history in self._chats.values():
                _forget_memory(history.sent)
                if history.before:
                    history.before.invalidate_memory()
            for delivery in self._pending.values():
                delivery.invalidate_memory()

    def _clear(self, chat: str) -> None:
        self._chats.pop(chat, None)
        for key in tuple(self._pending):
            if key[0] == chat:
                del self._pending[key]
