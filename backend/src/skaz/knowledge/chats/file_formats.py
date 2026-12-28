"""Text-only attachment formats. No external resources, embedded objects or RTF fields."""

from __future__ import annotations

import re

from lxml import etree  # type: ignore[import-untyped]

from ..sources.html import ArticleRejected, extract_page
from ..sources.intake import SourceRejected

_DESTINATIONS = frozenset(
    [
        "fonttbl",
        "colortbl",
        "stylesheet",
        "info",
        "generator",
        "pict",
        "object",
        "objdata",
        "filetbl",
        "revtbl",
        "rsidtbl",
        "datastore",
        "xmlnstbl",
        "listtable",
        "listoverridetable",
        "latentstyles",
        "fldinst",
        "nonshppict",
        "shppict",
        "shp",
        "annotation",
        "header",
        "headerl",
        "headerr",
        "footer",
        "footerl",
        "footerr",
    ]
)
_CONTROLS = {
    "par": "\n",
    "line": "\n",
    "tab": "\t",
    "cell": "\t",
    "row": "\n",
    "emdash": "—",
    "endash": "–",
    "lquote": "‘",
    "rquote": "’",
    "ldblquote": "“",
    "rdblquote": "”",
    "bullet": "•",
}
_TOKEN = re.compile(rb"\\(?:([a-zA-Z]+)(-?\d+)? ?|'([0-9a-fA-F]{2})|(.))|([{}])|([^{}\\]+)", re.S)


def rtf_text(data: bytes) -> str:
    """Interpret the small subset of RTF that contributes visible characters."""
    encoding, skip, hidden, alternate = "cp1252", False, False, 1
    stack: list[tuple[str, bool, bool, int]] = []
    result: list[str] = []
    pos = fallback = 0
    while match := _TOKEN.match(data, pos):
        pos = match.end()
        command, number, byte, symbol, brace, raw = match.groups()
        if brace:
            fallback = 0
            if brace == b"{":
                if len(stack) >= 512:
                    raise SourceRejected("This RTF is nested too deeply.")
                stack.append((encoding, skip, hidden, alternate))
            elif stack:
                encoding, skip, hidden, alternate = stack.pop()
            continue
        if command:
            name = command.decode().lower()
            value = int(number) if number and len(number) <= 10 else 1
            if name == "bin":
                pos += max(0, value)
            elif name in _DESTINATIONS:
                skip = True
            elif name == "v":
                hidden = bool(value)
            elif name == "ansicpg" and 1250 <= value <= 1258:
                encoding = f"cp{value}"
            elif name == "uc":
                alternate = max(value, 0)
            elif not skip and not hidden:
                if name == "u":
                    result.append(chr(value & 0xFFFF))
                    fallback = alternate
                elif name in _CONTROLS:
                    result.append(_CONTROLS[name])
            continue
        if symbol == b"*":
            skip = True
        if skip or hidden:
            continue
        if byte:
            raw = bytes.fromhex(byte.decode())
        elif symbol:
            raw = symbol if symbol in (b"\\", b"{", b"}") else {b"~": b" ", b"_": b"-"}.get(symbol, b"")
        raw = raw.replace(b"\r", b"").replace(b"\n", b"")
        result.append(raw[fallback:].decode(encoding, "replace"))
        fallback = max(0, fallback - len(raw))
    # RTF encodes supplementary characters as two signed UTF-16 units.
    return "".join(result).encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace")


def markup_text(text: str, suffix: str) -> str:
    if suffix == ".fb2":
        try:
            parser = etree.XMLParser(resolve_entities=False, no_network=True, load_dtd=False)
            root = etree.fromstring(re.sub(r"^\s*<\?xml[^>]*\?>", "", text).encode(), parser)
        except etree.XMLSyntaxError as error:
            raise SourceRejected("This book is damaged and can't be read.") from error
        for node in root.iter():
            if isinstance(node.tag, str):
                node.tag = etree.QName(node).localname.lower()
        etree.strip_elements(root, "binary", "image", "description", "stylesheet", with_tail=False)
        text = "\n".join(etree.tostring(body, encoding="unicode") for body in root.findall("body"))
    try:
        return "\n\n".join(p.text for p in extract_page(text).paragraphs)
    except ArticleRejected as error:
        raise SourceRejected(error.message) from error
