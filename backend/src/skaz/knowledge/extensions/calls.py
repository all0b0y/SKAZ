"""BB operation replay is scoped to one answer. Uncertainty survives a change of answer."""
from __future__ import annotations

import hashlib
import json
import threading
from dataclasses import dataclass
from typing import Any

from ..agents.tools import ToolInputError
from ..keyed_locks import KeyedLocks
from ..permissions.store import RunRef
from .consent import FAILURES, repeatable


def identity(chat: str, connection: str, tool: str, arguments: dict[str, Any]) -> str:
    try:
        data = json.dumps([chat, connection, tool, arguments], allow_nan=False, sort_keys=True)
    except (ValueError, TypeError, RecursionError):
        raise ToolInputError("Use finite JSON arguments.") from None
    return hashlib.sha256(data.encode()).hexdigest()


@dataclass
class Outcome:
    action: str
    payload: dict[str, Any]

    def replay(self, action: str, tool: dict[str, Any]) -> dict[str, Any] | None:
        if self.action != action:
            raise ToolInputError(FAILURES["changed"])
        if repeatable(tool):
            return None
        return {**self.payload, "repeated": True,
                "note": "Returning the previous result. No new call was made. Use again=true to repeat."}


class Calls:
    """Only digests identify arguments. No connection, schema or permission is cached."""

    def __init__(self) -> None:
        self.locks = KeyedLocks()
        self.uncertain: set[str] = set()
        self._answers: dict[str, tuple[str, dict[str, Outcome]]] = {}
        self._lock = threading.Lock()

    def answer(self, ref: RunRef) -> dict[str, Outcome]:
        with self._lock:
            current = self._answers.get(ref.run_id)
            if current is None or current[0] != ref.message_id:
                current = self._answers[ref.run_id] = (ref.message_id, {})
            return current[1]

    def forget(self, activation: str) -> None:
        with self._lock:
            self._answers.pop(activation, None)
