"""Streaming parser of the agent's link syntax (pure; no library access).

The agent writes plain Markdown plus:

* ``⟦m:<material_id>:<seg>⟧`` (``<seg>`` may be ``seg-12``), optionally with the
  verbatim words it relied on: ``⟦m:<material_id>:<seg>|<exact words>⟧``;
* ``⟦p:<page_id>⟧`` or ``⟦p:<page_id>#<block_id>⟧``;
* ``⟦w:<passage_id>⟧`` for a complete passage issued by SKAZ's web reader;
* ``⟦frame:<visual_id>⟧`` for a linked frame supplied to this turn;
* a fenced block ```` ```skaz-connection ```` holding JSON;
* a fenced answer block ```` ```skaz-block ```` holding JSON (P1), or a canvas ```` ```skaz-canvas ````
  holding A2UI JSON lines: its opening is reported at once (``BlockStart``: the chat shows a
  placeholder while it streams), its data when it closes.
  Objects in JSON or unlabelled fences keep their original Markdown until validation succeeds.

Text arrives in arbitrary deltas, so the parser holds back only what could
still become a token or a fence opener, and releases everything else at once.
Tokens are returned unchecked; ``chats.resolve`` checks their ids.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Literal

OPEN, CLOSE = "⟦", "⟧"
FENCE_INFO = "skaz-connection"
BLOCK_FENCE_INFO = "skaz-block"
#: A2UI canvas (``answer_blocks.canvas``): JSON lines of components and local data.
CANVAS_FENCE_INFO = "skaz-canvas"
MAX_TOKEN_CHARS = 1200
MAX_FENCE_CHARS = 48_000
_LIST_MARKER = r"(?:[-+*]|[0-9]{1,9}[.)])"
_FENCE_PREFIX = rf"[ \t]{{0,12}}(?:{_LIST_MARKER}[ \t]{{1,4}})?"
_FENCE_OPEN = re.compile(rf"^{_FENCE_PREFIX}(`{{3,}}|~{{3,}})([^`\r\n]*)\r?\n", re.MULTILINE)
_FENCE_TAIL = re.compile(_FENCE_PREFIX + r"(?:[-+*]|[0-9]{1,9}[.)]?|`{1,2}|~{1,2}|(?:`{3,}|~{3,})[^`\n]*)?")
_FENCE_CLOSE = re.compile(r"^[ \t]{0,12}`{3,}[ \t]*\r?$", re.MULTILINE)
_Fence = Literal["connection", "block", "canvas", "possible", "candidate", "code"]
_MATERIAL = re.compile(r"(mat-[A-Za-z0-9-]{1,80}):(?:seg-)?([1-9]\d{0,8})(?:\|(.*))?", re.DOTALL)
_PAGE = re.compile(r"(pg-[A-Za-z0-9-]{1,80})(?:#(c-[A-Za-z0-9-]{1,120}))?")
_FRAME = re.compile(r"vis-[A-Za-z0-9-]{1,192}")
TOKEN_PATTERN = re.compile(r"⟦[^⟦⟧]*⟧")


@dataclass(frozen=True)
class KnowledgeOut:
    """A disclosure marker, never a tool invocation."""


@dataclass(frozen=True)
class TextOut:
    text: str


@dataclass(frozen=True)
class CiteToken:
    material_id: str
    seg: int
    quote: str | None


@dataclass(frozen=True)
class WebCiteToken:
    id: str


@dataclass(frozen=True)
class PageToken:
    page_id: str
    block_id: str | None


@dataclass(frozen=True)
class FrameToken:
    visual_id: str


@dataclass(frozen=True)
class ConnectionOut:
    payload: str


@dataclass(frozen=True)
class BlockStart:
    """A ```` ```skaz-block ```` fence opened; its data follows when it closes."""


Cut = Literal["", "unfinished", "too_long"]


@dataclass(frozen=True)
class BlockData:
    """The JSON of an answer block; ``cut``: its fence never closed (``unfinished``) or ran too long."""

    payload: str
    cut: Cut = ""
    fallback: str | None = None  # A tentative block stays code on any validation failure.
    #: A ``skaz-canvas`` fence (A2UI JSON lines), not a ``skaz-block`` object.
    canvas: bool = False


Output = (KnowledgeOut | TextOut | CiteToken | WebCiteToken | PageToken | FrameToken | ConnectionOut
          | BlockStart | BlockData)


def parse_token(body: str) -> CiteToken | WebCiteToken | PageToken | FrameToken | KnowledgeOut | None:
    """Parse a reference without its brackets."""
    if body == "knowledge":
        return KnowledgeOut()
    kind, sep, rest = body.partition(":")
    if not sep:
        return None
    rest = rest.strip()
    if kind == "m":
        match = _MATERIAL.fullmatch(rest)
        if match is None:
            return None
        quote = match.group(3)
        quote = quote.strip().strip("\"“”«»'").strip() if quote is not None else None
        return CiteToken(match.group(1), int(match.group(2)), quote or None)
    if kind == "w" and re.fullmatch(r"wp-[0-9a-f]{12}", rest):
        return WebCiteToken(rest)
    if kind == "p":
        match = _PAGE.fullmatch(rest)
        return PageToken(match.group(1), match.group(2)) if match else None
    if kind == "frame" and _FRAME.fullmatch(rest):
        return FrameToken(rest)
    return None


def strip_tokens(text: str) -> str:
    """Model text with every bracket token removed (used for text inside connection blocks)."""
    return TOKEN_PATTERN.sub("", text).replace(OPEN, "").replace(CLOSE, "")


class StreamParser:
    def __init__(self) -> None:
        self._buffer = ""
        #: Whether ``_buffer`` starts at the beginning of a line (fences open only there).
        self._line_start = True
        self._after_disclosure = False
        self._fence: _Fence | None = None
        self._opening = ""
        self._close = _FENCE_CLOSE

    def feed(self, text: str) -> list[Output]:
        self._buffer += text
        out: list[Output] = []
        while True:
            produced = self._step(final=False)
            if produced is None:
                return [item for item in out if not (isinstance(item, TextOut) and not item.text)]
            out.extend(produced)

    def finish(self) -> list[Output]:
        out: list[Output] = []
        while True:
            produced = self._step(final=True)
            if produced is None:
                break
            out.extend(produced)
        if self._fence and self._fence != "code":
            out.append(self._fenced(self._buffer, "unfinished"))
        elif self._buffer:
            out.append(TextOut(self._buffer.replace(OPEN, "")))
        self._buffer, self._fence = "", None
        return [item for item in out if not (isinstance(item, TextOut) and not item.text)]

    # -- one step ---------------------------------------------------------------

    def _emit_text(self, text: str) -> list[Output]:
        if not text:
            return []
        self._line_start = text.endswith("\n")
        return [TextOut(text)]

    def _consume(self, length: int) -> str:
        self._after_disclosure = False
        taken, self._buffer = self._buffer[:length], self._buffer[length:]
        return taken

    def _step(self, *, final: bool) -> list[Output] | None:
        if not self._buffer:
            return None
        if self._fence and self._fence != "code":
            return self._fence_step(final=final)
        fence = self._fence_start(final=final)
        token_at = self._buffer.find(OPEN)
        if fence is not None and (token_at < 0 or fence.start() <= token_at):
            if self._fence == "code":
                self._fence = None
                return self._emit_text(self._consume(fence.end() + 1))
            after_disclosure = self._after_disclosure and fence.start() == 0
            before = self._consume(fence.start())
            self._opening = self._consume(fence.end() - fence.start())
            ticks, info = fence.groups()
            # An ordinary code fence's closing line must not open an unlabelled JSON fence.
            self._close = (_FENCE_CLOSE if ticks == "```" else
                           re.compile(r"^[ \t]{0,12}" + ticks + ticks[0] + r"*[ \t]*\r?$", re.MULTILINE))
            self._line_start = True
            opened = self._emit_text(before)
            label = info.strip().lower()
            # Paper also recognises tildes for canvases. Other ~ fences
            # remain ordinary examples and must shield nested backticks.
            if (ticks[0] == "~" or after_disclosure) and label != CANVAS_FENCE_INFO:
                label = "code"
            if label in (BLOCK_FENCE_INFO, CANVAS_FENCE_INFO):
                self._fence = "block" if label == BLOCK_FENCE_INFO else "canvas"
                opened.append(BlockStart())
            elif label == FENCE_INFO:
                self._fence = "connection"
            elif label in ("", "json"):
                self._fence = "possible"
            else:
                self._fence = "code"
                opened.append(TextOut(self._opening))
            return opened
        if token_at >= 0:
            if token_at > 0:
                return self._emit_text(self._consume(token_at))
            close = self._buffer.find(CLOSE)
            newline = self._buffer.find("\n")
            reopened = self._buffer.find(OPEN, 1)
            if reopened >= 0 and (close < 0 or reopened < close) and (newline < 0 or reopened < newline):
                return self._orphan(reopened)  # another "⟦" before any "⟧": the first one is no token
            if close >= 0 and (newline < 0 or close < newline):
                body = self._consume(close + 1)[1:-1]
                token = parse_token(body)
                # A leading disclosure can be immediately followed by a canvas
                # opener, even across deltas. Other fences remain literal code.
                self._after_disclosure = (
                    self._line_start and self._fence is None and isinstance(token, KnowledgeOut)
                )
                self._line_start = self._after_disclosure
                return [token] if token is not None else [TextOut("")]
            if newline >= 0:
                return self._orphan(newline)
            if len(self._buffer) > MAX_TOKEN_CHARS or final:
                return self._orphan(len(self._buffer))
            return None
        # Plain text: keep back a trailing partial line that may still become a fence opener.
        held = self._partial_fence_tail()
        if held == len(self._buffer) and not final:
            return None
        if final:
            held = 0
        return self._emit_text(self._consume(len(self._buffer) - held)) or None

    def _orphan(self, boundary: int) -> list[Output]:
        """A "⟦" that never closes: a half-written reference (``m:``/``p:``…) is dropped up to
        ``boundary`` so no unchecked id reaches the text; any other bracket alone is dropped."""
        if self._buffer[1:3] in ("m:", "p:"):
            self._consume(boundary)
        else:
            self._consume(1)
        return [TextOut("")]

    def _fence_start(self, *, final: bool) -> re.Match[str] | None:
        if self._fence == "code":
            close = self._close.search(self._buffer, 0 if self._line_start else 1)
            return close if close and (final or close.end() < len(self._buffer)) else None
        for match in _FENCE_OPEN.finditer(self._buffer):
            if match.start() > 0 or self._line_start:
                return match
        return None

    def _partial_fence_tail(self) -> int:
        """Length of the trailing text to hold: an unfinished line that could open a fence."""
        newline = self._buffer.rfind("\n")
        if newline < 0 and not self._line_start:
            return 0
        tail = self._buffer[newline + 1:]
        return len(tail) if _FENCE_TAIL.fullmatch(tail) else 0

    def _fence_step(self, *, final: bool) -> list[Output] | None:
        if self._fence == "possible":
            body = self._buffer.lstrip()
            if not body and len(self._buffer) <= MAX_FENCE_CHARS:
                return None
            if body.startswith("{"):
                self._fence = "candidate"
                return [BlockStart()]
            self._fence = "code"
            return [TextOut(self._opening)]
        close = self._close.search(self._buffer, 0 if self._line_start else 1)
        if close is None or (close.end() == len(self._buffer) and not final):
            if len(self._buffer) > MAX_FENCE_CHARS:
                payload, self._buffer = self._buffer, ""
                output = self._fenced(payload, "too_long")
                self._fence = "code"
                self._line_start = payload.endswith("\n")
                return [output]
            return None  # wait for the closing fence; ``finish`` reports an unterminated block
        payload = self._consume(close.start())
        closing = self._consume(close.end() - close.start() + 1)
        output = self._fenced(payload, "too_long" if len(payload) > MAX_FENCE_CHARS else "", closing)
        self._fence = None
        self._line_start = True
        return [output]

    def _fenced(self, payload: str, cut: Cut = "", closing: str = "") -> ConnectionOut | BlockData | TextOut:
        if self._fence == "connection":
            return ConnectionOut(payload)
        if self._fence in ("block", "canvas"):
            return BlockData(payload, cut, canvas=self._fence == "canvas")
        if self._fence == "candidate":
            return BlockData(payload, cut, self._opening + payload + closing)
        return TextOut(self._opening + payload + closing)
