"""Check library references in a main-owned BB answer projection without storing it."""
from __future__ import annotations

from ..chats.blocks import AnswerBlocks
from ..chats.model import KnowledgePart, Part, TextPart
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
from ..chats.resolve import MaterialReader, Resolver
from ..permissions.source_scope import SourceScope


def project_answer(reader: MaterialReader, scope: SourceScope | None, chat_id: str,
                   text: str) -> tuple[Part, ...]:
    parser = StreamParser()
    resolver = Resolver(reader.kb, reader, library_allows=scope.allows if scope is not None else None)
    blocks = AnswerBlocks(reader.kb, resolver, chat_id)
    parts: list[Part] = []
    ordinal = 0
    for output in (*parser.feed(text), *parser.finish()):
        part: Part | None = None
        if isinstance(output, TextOut):
            previous = parts[-1] if parts else None
            if isinstance(previous, TextPart):
                parts[-1] = TextPart(previous.text + output.text)
                continue
            part = TextPart(output.text)
        elif isinstance(output, CiteToken):
            part = resolver.cite(output)
        elif isinstance(output, WebCiteToken):
            part = resolver.web_cite(output, chat_id)
        elif isinstance(output, PageToken):

            part = resolver.page(output)
        elif isinstance(output, KnowledgeOut):
            part = KnowledgePart()
        elif isinstance(output, ConnectionOut):
            part = resolver.connection(output.payload)
        elif isinstance(output, BlockData):
            ordinal += 1
            part = blocks.resolve(output.payload, f"blk-bb-{ordinal}", output.cut)
        if part is not None:
            parts.append(part)
    return tuple(parts)
