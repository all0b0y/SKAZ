"""Fit complete context blocks into a measured window without cutting data envelopes."""
from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from ..agents.context_parts import ContextKind


@dataclass(frozen=True)
class Addition:
    text: str
    short: str = ""
    kind: ContextKind = "skills"
    name: str = ""


def cost(text: str) -> int:
    # One token per UTF-8 byte, including the separator from the user's message.
    return len(text.encode()) + 2 if text else 0


# Electron appends the released text as one non-empty agent-only message.
_SHORT_CHECK = ("Answer the last request. Use the requested language, then the chosen language, "
                "then the question's language. Cite sources.")


def check_hint(room: int | None) -> str:
    if room is None or cost(_SHORT_CHECK) <= room:
        return _SHORT_CHECK
    return "Reply."


def unavailable(key: str) -> str:
    return f"Open source {key} unavailable. Disregard earlier text."


def fit(parts: Sequence[Addition], room: int | None) -> list[str]:
    """Reserve addresses before expanding excerpts, highest priority first."""
    if room is None:
        return [part.text for part in parts]
    result = [""] * len(parts)
    for index, part in enumerate(parts):
        if part.short and cost(part.short) <= room:
            result[index] = part.short
            room -= cost(part.short)
    for index, part in enumerate(parts):
        extra = cost(part.text) - cost(result[index])
        if extra <= room:
            result[index] = part.text
            room -= extra
    return result
