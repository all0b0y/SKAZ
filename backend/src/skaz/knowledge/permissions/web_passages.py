"""Give the agent opaque references to complete spans of the text it actually received."""
from __future__ import annotations

import re
from typing import Any

from ..ids import new_id

# Preserve original offsets. A page header, menu item or a clipped tail is not a quotation.
_LINE = re.compile(r"[^\r\n]+")
_END = re.compile(r"""(?:(?<![.!?…])[.!?…]++["'»”’)\]]*+(?=\s|$)|(?<![。！？])[。！？]++[」』】”]*+)""")
_WORDS = re.compile(r"\w+")
_CJK = re.compile(r"[\u3040-\u30ff\u3400-\u9fff]")
_TARGET = 1200
_BOUNDARY = re.compile(r"""(?:[.!?…]["'»”’)\]]*+(?=\s)|[。！？\n\r])""")


def whole_prefix(piece: str, following: str) -> str:
    """End near the budget on a natural break. The remaining characters start the next read."""
    if not following or following[0] in "\r\n":
        return piece
    breaks = _BOUNDARY.finditer(piece + following[0], max(0, len(piece) - _TARGET))
    end = max((b.end() for b in breaks if b.end() <= len(piece)), default=len(piece))
    return piece[:end]


def starts_inside(previous: str, piece: str) -> bool:
    if not previous or not piece or piece[0] in "\r\n":
        return False
    return not any(match.end() == len(previous) for match in _BOUNDARY.finditer(previous + piece[0]))


def find_start(text: str, offset: int, match: int) -> int:
    """Include the start of the matching sentence, even for long paragraphs."""
    goal = max(offset, match - 240)
    if not goal or goal == offset:
        return goal
    breaks = _BOUNDARY.finditer(text, max(offset, match - _TARGET), goal + 1)
    return max((b.end() for b in breaks if b.end() <= goal), default=max(offset, match - _TARGET))


def passage_refs(text: str, *, starts_mid: bool = False, ends_mid: bool = False,
                 focus: int | None = None) -> list[dict[str, Any]]:
    """Offsets are relative to this read, never to a different page revision or a search snippet."""
    refs: list[dict[str, Any]] = []

    def append(start: int, end: int) -> None:
        fragment = text[start:end]
        content = fragment.strip()
        if len(content) < 8 or (not _CJK.search(content) and len(_WORDS.findall(content)) < 3):
            return
        start += len(fragment) - len(fragment.lstrip())
        refs.append({"cite": f"⟦w:{new_id('wp')}⟧", "start": start, "end": start + len(content),
                     "lead": content[:45]})

    for line in _LINE.finditer(text):
        start, end = line.span()
        cuts = [match.end() for match in _END.finditer(text, start, end)]
        if starts_mid and start == 0:
            if not cuts:
                continue
            start = cuts.pop(0)
        if ends_mid and end == len(text):
            if not cuts:
                continue
            end = cuts[-1]
        # Keep an ordinary paragraph together. Split long ones only between complete sentences.
        previous = start
        for cut in (*cuts, end):
            if cut - start > _TARGET and previous > start:
                append(start, previous)
                start = previous
            previous = cut
        append(start, end)
    # Prefer the requested text and complete statements over navigation on long pages.
    if len(refs) > 24:
        def rank(ref: dict[str, Any]) -> tuple[bool, bool, int]:
            a, b = ref["start"], ref["end"]
            return (focus is not None and a <= focus < b, bool(_END.search(text, a, b)), b - a)

        return sorted(sorted(refs, key=rank, reverse=True)[:24], key=lambda ref: ref["start"])
    return refs
