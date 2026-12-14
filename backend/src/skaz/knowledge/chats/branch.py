"""Copy a conversation prefix without carrying live controls or grants into a new chat."""
from __future__ import annotations

import sqlite3
from collections.abc import Sequence
from dataclasses import replace

from ..ids import new_id
from .model import (
    FilePart,
    MemoryPart,
    Message,
    Part,
    PermissionPart,
    QuestionPart,
    ResearchPart,
    StudyPart,
    TextPart,
    WebSearchPart,
)


def _snapshot(connection: sqlite3.Connection, source_id: str, part: Part) -> Part:
    # A branch cannot answer, undo or grade something on behalf of its source chat.
    if isinstance(part, PermissionPart):
        request = connection.execute(
            "SELECT title, status FROM permission_requests WHERE chat_id = ? AND id = ?",
            (source_id, part.permission_id),
        ).fetchone()
        return TextPart(f"{request[0]} ({request[1]})" if request else "Permission request unavailable")
    if isinstance(part, QuestionPart):
        question = connection.execute(
            "SELECT question, answer FROM agent_questions WHERE chat_id = ? AND id = ?",
            (source_id, part.question_id),
        ).fetchone()
        return TextPart("\n".join(filter(None, question)) if question else "Question unavailable")
    if isinstance(part, WebSearchPart):
        search = connection.execute(
            "SELECT query, status FROM web_search_requests WHERE chat_id = ? AND id = ?",
            (source_id, part.search_id),
        ).fetchone()
        return TextPart(f"Web search: {search[0]} ({search[1]})" if search else "Web search unavailable")
    if isinstance(part, StudyPart):
        return TextPart(part.title)
    if isinstance(part, FilePart):
        return TextPart(f"File in original chat: {part.name}")
    return part


def copy_messages(
    connection: sqlite3.Connection, branch_id: str, source: Sequence[Message],
) -> list[Message]:
    ids = {item.id: new_id("msg") for item in source}
    copies: list[Message] = []
    for item in source:
        given = item.input
        if given:
            selection = given.selection
            if selection and selection.message_id in ids:
                selection = replace(selection, message_id=ids[selection.message_id])
            quotes = tuple(
                replace(quote, id=branch_id, message_id=ids[quote.message_id])
                if quote.source == "chat" and quote.id == item.chat_id and quote.message_id in ids
                else quote for quote in given.quotes
            )
            given = replace(given, selection=selection, quotes=quotes)
        copies.append(replace(
            item, id=ids[item.id], chat_id=branch_id, input=given,
            reply_to=ids.get(item.reply_to) if item.reply_to else None,
            # Memory chips must never turn into context, and legacy research controls are hidden.
            parts=tuple(_snapshot(connection, item.chat_id, part) for part in item.parts
                        if not isinstance(part, MemoryPart | ResearchPart)),
        ))
    return copies
