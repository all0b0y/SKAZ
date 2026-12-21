"""Check library references in a main-owned BB answer projection without storing it."""
from __future__ import annotations

import re
from dataclasses import replace
from typing import Literal

from ..api.citation_details import citation_details
from ..chats.blocks import AnswerBlocks
from ..chats.model import CitePart, KnowledgePart, Part, TextPart
from ..chats.parsing import (
    BlockData,
    CiteToken,
    ConnectionOut,
    KnowledgeOut,
    PageToken,
    StreamParser,
    TextOut,
    WebCiteToken,
)
from ..chats.resolve import MaterialReader, Resolver, quote_status
from ..markdown.text import normalize_text
from ..permissions.source_scope import SourceScope

_NATIVE_CITATION = re.compile(
    r"\ue200cite(?:\ue202turn\d+(?:search|view|news|open)\d+)+\ue201|"
    r"\bciteturn\d+(?:search|view|news|open)\d+\b"
)
_UNVERIFIED_WEB = "[Web source unavailable]"
_WEB_NOTICE = re.escape(_UNVERIFIED_WEB)
_WEB_GROUP = re.compile(rf"{_WEB_NOTICE}(?:\s*(?:[,;]\s*)?{_WEB_NOTICE})+")


class _CheckedResolver(Resolver):
    def cite(self, token: CiteToken) -> CitePart | None:
        if self.library_allows is not None and not self.library_allows(token.material_id):
            return None
        fragment = self.reader.fragment(token.material_id, token.seg)
        if not fragment:
            return None
        status = quote_status(token.quote, fragment.text)
        return CitePart(token.material_id, token.seg, token.quote if status == "matched" else None, status)


# Deliberately narrow. A number with different units, other qualifiers, a question or a
# paraphrase is not enough for a mechanical contradiction. A quote by itself proves nothing.
_READING = re.compile(
    r"([A-Za-zА-Яа-яЁё ]{3,120} (?:was|is|equals|составил[аои]?|равен|равна|равно) )"
    r"(0|[1-9][0-9]{0,12})( (?:litres?|liters?|литр(?:а|ов)?|kg|кг|points?|балл(?:а|ов)?))",
    re.IGNORECASE,
)


def literal_claim(claim: str, passage: str) -> Literal["unverified", "supported", "contradicted"]:
    a = _READING.fullmatch(normalize_text(claim).removesuffix("."))
    b = _READING.fullmatch(normalize_text(passage).removesuffix("."))
    if (not a or not b or a[1] != b[1] or a[3] != b[3]
            or re.search(r"\b(?:не|not|if|если|either|или|when|когда|possibly|возможно)\b", a[1], re.I)):
        return "unverified"
    return "supported" if a[2] == b[2] else "contradicted"


def project_answer(reader: MaterialReader, scope: SourceScope | None, chat_id: str,
                   text: str) -> tuple[Part, ...]:
    parser = StreamParser()
    resolver = _CheckedResolver(reader.kb, reader, library_allows=scope.allows if scope is not None else None)
    blocks = AnswerBlocks(reader.kb, resolver, chat_id)
    parts: list[Part] = []
    ordinal = 0
    outputs = (*parser.feed(text), *parser.finish())
    materials = {token.material_id for token in outputs if isinstance(token, CiteToken)
                 and (scope is None or scope.allows(token.material_id))}
    deleted: set[str] = set()
    if materials:
        with reader.kb.db.read() as connection:
            meta = citation_details(connection, reader.kb.view().library_id or "", materials)
        deleted = {key for key, details in meta.items() if details.get("deleted_at")}
    for output in outputs:
        part: Part | None = None
        if isinstance(output, TextOut):
            part = TextPart(_NATIVE_CITATION.sub(_UNVERIFIED_WEB, output.text))
        elif isinstance(output, CiteToken):
            # A deletion receipt may preserve position, never the model's quote or cached material.
            part = (CitePart(output.material_id, output.seg, quote_status="unavailable")
                    if output.material_id in deleted
                    else resolver.cite(output) or TextPart("[Source unavailable]"))
            if isinstance(part, CitePart) and part.quote_status != "unavailable" and parts:
                previous = parts[-1]
                fragment = reader.fragment(part.material_id, part.seg)
                if isinstance(previous, TextPart) and fragment:
                    part = replace(part, claim_status=literal_claim(previous.text, fragment.text))
        elif isinstance(output, WebCiteToken):
            part = resolver.web_cite(output, chat_id) or TextPart(_UNVERIFIED_WEB)
        elif isinstance(output, PageToken):
            part = resolver.page(output)
        elif isinstance(output, KnowledgeOut):
            part = KnowledgePart()
        elif isinstance(output, ConnectionOut):
            part = resolver.connection(output.payload)
        elif isinstance(output, BlockData):
            part = blocks.from_fence(output, f"blk-bb-{ordinal + 1}")
            if not isinstance(part, TextPart):
                ordinal += 1
        if isinstance(part, TextPart) and parts and isinstance(parts[-1], TextPart):
            parts[-1] = TextPart(parts[-1].text + part.text)
        elif part is not None:
            parts.append(part)
    # One notice per citation cluster. A new claim or a verified source separates clusters.
    return tuple(
        TextPart(_WEB_GROUP.sub(_UNVERIFIED_WEB, part.text), part.frame_citations)
        if isinstance(part, TextPart) and _UNVERIFIED_WEB in part.text else part
        for part in parts
    )
