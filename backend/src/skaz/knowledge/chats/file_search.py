"""Line excerpts from the original attachment, with character offsets into the same text."""
from __future__ import annotations

import re
from collections.abc import Iterator
from typing import Any

_MARK = re.compile(r'^\[(?:(Page \d+|Slide \d+)|Sheet “(.*?)”.*?)\]', re.M)


def _hits(text: str, query: str) -> Iterator[tuple[int, int]]:
    # Match variable whitespace where it occurs, without flattening the document.
    # Only case folding can expand characters. Map both boundaries back in one pass.
    folded = text.casefold().replace("ё", "е")
    pattern = r"\s+".join(map(re.escape, query.casefold().replace("ё", "е").split()))
    if not pattern:
        return
    matches = re.finditer(pattern, folded)
    if len(folded) == len(text):
        for match in matches:
            yield match.span()
        return
    pos = original = 0
    for match in matches:
        if match.start() < pos:
            continue
        while pos < match.start():
            pos += len(text[original].casefold())
            original += 1
        start = original if pos == match.start() else original - 1
        while pos < match.end():
            pos += len(text[original].casefold())
            original += 1
        yield start, original


def _line(text: str, start: int) -> str:
    return text[start:start + 1024].partition("\n")[0]


def excerpts(text: str, query: str, offset: int, *, table: bool) -> dict[str, Any]:
    """Bound work per returned chunk even for a file containing one very long line."""
    marks = iter(_MARK.finditer(text))
    mark = next(marks, None)
    place, header = "", _line(text, 0) if table else ""
    matches: list[dict[str, Any]] = []
    left = right = total = 0
    following = None
    for start, end in _hits(text, query):
        total += 1
        if start < offset or following is not None:
            continue
        while mark and mark.start() <= start:
            place = (mark[1] or mark[2])[:300]
            header = _line(text, mark.end() + 1) if mark[2] else ""
            mark = next(marks, None)
        begin = text.rfind("\n", max(0, start - 2001), start) + 1
        stop = text.find("\n", end, end + 2001)
        if stop < 0:
            stop = len(text)
        if stop - begin > 2000:
            begin, stop = max(begin, offset, start - 320), min(stop, end + 480)
        # Even a line made of JSON escapes fits with its header and location.
        stop = min(stop, begin + 3200)
        if matches and begin <= right + 1 and place == matches[-1]["place"] and stop - left <= 3200:
            right = max(right, stop)
            continue
        if matches:
            # Dense matches in a single long line can overlap the previous window.
            # Split at a hit, never emit the start of the next window twice.
            right = min(right, start)
            matches[-1]["text"] = text[left:right]
            if len(matches) >= 32 or sum(len(m["text"]) for m in matches) >= 24_000:
                following = start
                continue
            begin = max(begin, right)
        left, right = begin, stop
        matches.append({"offset": left, "text": "", "place": place, "header": header, "first": start})
    if matches:
        matches[-1]["text"] = text[left:right]
    return {"matches": matches, "total": total, "next_offset": following}
