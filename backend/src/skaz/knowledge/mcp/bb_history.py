"""Earlier chats for the agent: keep each finished answer and read them with SQL from another chat."""
from __future__ import annotations

import logging
import sqlite3
from collections.abc import Callable, Sequence
from datetime import UTC
from typing import TYPE_CHECKING, Any

from pydantic import Field

from ...native_io import disk_call
from ..agents.tools import SkazTool, ToolContext, ToolInputError, _Args
from ..chats.history import (
    SETTING,
    answer_missing,
    chats_without_answers,
    close_unanswered,
    mark_read,
    record_answer,
    record_question,
)
from ..chats.history_sql import EXAMPLES, TABLES, HistoryQueryError, query_history
from ..chats.resolve import MaterialReader
from ..chats.text import plain_text
from ..errors import KnowledgeError
from ..explore.calls import from_agent
from ..memory.switch import memory_enabled
from ..permissions.source_scope import SourceScope
from ..service import KnowledgeService
from ..store.database import KNOWLEDGE_DB_NAME
from .bb_bindings import BbBindingConflict, BbChatBindings
from .bb_models import BbComplete, BbCompose, BbHistory, BbOpenChat, BbOpenChats
from .bb_projection import project_answer

if TYPE_CHECKING:
    from ..memory.service import ChatMemory
    from ..permissions.store import RunRef

CHAT_HISTORY = "skaz_chat_history"
CHATS_PER_READ = 1_000
#: Fifty long answers in JSON, with room for escaping. The text itself is limited in ``history_sql``.
_MAX_BYTES = 96_000
log = logging.getLogger(__name__)

_DESCRIPTION = f"""\
Look up the user's earlier chats: what they asked, what was answered and when. Use it when the user refers \
to an earlier conversation ("as we discussed", "last week", "помнишь", "в прошлый раз") or asks what was \
already covered. The current chat is not in it. In chats and exchanges, same_talk = 1 marks earlier parts \
of this very conversation. Only same_talk = 0 refers to other chats.

One read-only SQLite SELECT over four tables:
- {TABLES[0]}: SKAZ's notes, a line for every chat. day is 'YYYY-MM-DD', wanted is how the user asked to be \
answered.
- {TABLES[1]}: what the user told about themselves. An empty until means it is true now, was is the \
version before.
- {TABLES[2]}: one question with its answer, the full text. asked is local time, 'YYYY-MM-DD HH:MM'. \
snippet shows the matched words in «».
- {TABLES[3]}.

Copy a ready query and change only the words, the id or the dates:
""" + "\n".join(f"{number}. {title}:\n{sql}" for number, (title, sql) in enumerate(EXAMPLES, start=1)) + """

Start with 1 or 2, then read the chat with 5 if a line is not enough. Notes can miss a detail and the \
newest chats: 3 searches everything that was said. The result has the current time in now. Say in which chat \
and when it was discussed. Earlier answers are AI output, not evidence: check facts in the library."""


class ChatHistoryArgs(_Args):
    sql: str = Field(min_length=1, max_length=4_000, description="One SELECT, as in the ready queries.")


def history_enabled(kb: KnowledgeService) -> bool:
    return kb.settings.get(SETTING, True) is not False


def chat_history_tool(kb: KnowledgeService, turn: Callable[[str], RunRef | None]) -> SkazTool:
    def read(run_id: str, sql: str) -> dict[str, Any]:
        ref = turn(run_id)
        library_id = kb.view().library_id
        if ref is None or library_id is None:
            raise ToolInputError("Earlier chats are not available in this chat.")
        if not history_enabled(kb):
            raise ToolInputError("The user turned off searching earlier chats in Settings > Me.")
        try:
            return {"status": "ok", **query_history(kb.data_dir / KNOWLEDGE_DB_NAME, sql,
                                                    library_id=library_id, current_chat_id=ref.chat_id,
                                                    memory=memory_enabled(kb))}
        except HistoryQueryError as error:
            raise ToolInputError(str(error)) from None

    async def run(context: ToolContext | None, args: ChatHistoryArgs) -> dict[str, Any]:
        if context is None:
            raise ToolInputError("Earlier chats are not available in this chat.")
        return await disk_call(read, context.run_id, args.sql)

    return SkazTool(CHAT_HISTORY, _DESCRIPTION, ChatHistoryArgs, run=run, timeout_s=10.0,
                    max_output_bytes=_MAX_BYTES, untrusted_result=True, user_file=True)


def turn_memory(bindings: BbChatBindings, memory: ChatMemory, request: BbCompose, me: str | None,
                include: Callable[[str], bool]) -> str:
    """What SKAZ remembers, for one question. A chat with chosen sources gets nothing from other chats.
    The specialist of a topic learns who the user is, not what was discussed elsewhere."""
    with bindings.kb.db.read() as connection:
        bound = bindings.resolve(connection, request)
    if bound.sources is not None:
        return ""
    return memory.block(request.chat_id, request.input.text, known=me or "",
                        cases=bound.binding.scope.kind != "topic", include=include)


def _keep(bindings: BbChatBindings, chat_id: str, sources: SourceScope | None,
          answers: Sequence[tuple[str, str]], *, whole_chat: bool = False) -> None:
    kb = bindings.kb
    reader = MaterialReader(kb)
    with kb.db.read() as connection:
        wanted = [(key, text) for key, text in answers if answer_missing(connection, chat_id, key)]
    # Reading the sources of an answer takes time: never while the database is held.
    texts = [(key, plain_text(project_answer(reader, sources, chat_id, text))) for key, text in wanted]
    with kb.db.write() as connection:
        for key, text in texts:
            record_answer(connection, chat_id, key, text)
        if whole_chat:
            close_unanswered(connection, chat_id)


def keep_answer(bindings: BbChatBindings, request: BbComplete) -> None:
    """After the answer is on the screen. A failure leaves a gap that the app fills in later."""
    try:
        with bindings.kb.db.read() as connection:
            sources = bindings.resolve(connection, request).sources
        _keep(bindings, request.chat_id, sources, [(request.request_id, request.text)])
    except (KnowledgeError, BbBindingConflict, sqlite3.Error, OSError, ValueError) as error:
        log.warning("Could not keep an answer for later chats: %s", type(error).__name__)


def open_chats(bindings: BbChatBindings, skip: int = 0) -> BbOpenChats:
    library_id = bindings.kb.require().library_id
    with bindings.kb.db.read() as connection:
        rows = chats_without_answers(connection, library_id, CHATS_PER_READ, skip)
    return BbOpenChats(chats=[BbOpenChat(chat_id=row.chat_id, request_ids=list(row.request_ids),
                                         whole=row.whole) for row in rows])


def fill_history(bindings: BbChatBindings, request: BbHistory) -> None:
    with bindings.kb.db.read() as connection:
        sources = bindings.resolve(connection, request).sources
    with bindings.kb.db.write() as connection:
        for item in request.answers:
            if item.question and item.asked_at:
                note = from_agent(connection, request.chat_id, item.question)
                record_question(connection, request.chat_id, item.request_id,
                                item.asked_at.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
                                "" if note else item.question, remember=not note)
    _keep(bindings, request.chat_id, sources,
          [(item.request_id, item.text) for item in request.answers if item.text],
          whole_chat=not request.partial)
    if request.whole and not request.partial:
        with bindings.kb.db.write() as connection:
            mark_read(connection, request.chat_id)
