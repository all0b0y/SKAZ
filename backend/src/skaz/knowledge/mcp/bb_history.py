"""Earlier chats for the agent: keep each finished answer and read them with SQL from another chat."""
from __future__ import annotations

import hashlib
import logging
import sqlite3
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from pydantic import Field

from ...native_io import disk_call
from ..agents.tools import SkazTool, ToolContext, ToolInputError, _Args
from ..api.chats import to_input
from ..api.schemas_chats import KbOpenContext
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
from ..chats.model import Message, TextPart
from ..chats.resolve import MaterialReader
from ..chats.text import plain_text
from ..errors import KnowledgeError
from ..explore.calls import from_agent
from ..ids import material_timestamp
from ..memory.recall import memory_block
from ..memory.switch import memory_access
from ..permissions.source_scope import SourceScope
from ..service import KnowledgeService
from ..store.database import KNOWLEDGE_DB_NAME
from ..study.store import StudyStore
from .bb_bindings import BbBindingConflict, BbChatBindings, ResolvedBinding
from .bb_models import BbComplete, BbHistory, BbOpenChat, BbOpenChats, BbSourceInput, BbThread
from .bb_projection import project_answer

if TYPE_CHECKING:
    from ..permissions.store import RunRef
    from .bb_me import BbMeEdits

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
            with memory_access(kb) as access, kb.db.read() as conn:
                version = access.version(conn)
                enabled = access.enabled(conn)
            result = query_history(kb.data_dir / KNOWLEDGE_DB_NAME, sql, library_id=library_id,
                                   current_chat_id=ref.chat_id, memory=enabled)
            if (not ref.same_run(turn(run_id)) or kb.view().library_id != library_id
                    or not history_enabled(kb)):
                raise ToolInputError("Access to earlier chats changed.")
            with memory_access(kb, protect=True) as fresh, kb.db.read() as conn:
                if enabled and fresh.version(conn) != version:
                    raise ToolInputError("Access to memory changed.")
            return {"status": "ok", **result}
        except HistoryQueryError as error:
            raise ToolInputError(str(error)) from None

    async def run(context: ToolContext | None, args: ChatHistoryArgs) -> dict[str, Any]:
        if context is None:
            raise ToolInputError("Earlier chats are not available in this chat.")
        return await disk_call(read, context.run_id, args.sql)

    return SkazTool(CHAT_HISTORY, _DESCRIPTION, ChatHistoryArgs, run=run, timeout_s=10.0,
                    max_output_bytes=_MAX_BYTES, untrusted_result=True, user_file=True)


@dataclass(frozen=True)
class Personalization:
    profile: str = ""
    memory: str = ""
    version: str = ""
    epoch: str | None = None


def receipt_question(row: sqlite3.Row) -> Message:
    """A request ID is unique inside its chat. Order by dispatch, never by queue reservation."""
    given = BbSourceInput.model_validate_json(row["user_input"]).model_copy(update={
        "context": KbOpenContext.model_validate_json(row["open_context"]),
    })
    source = hashlib.sha256(f"{row['chat_id']}|{row['request_id'].lower()}".encode()).hexdigest()
    seq = int(datetime.fromisoformat(row["dispatched_at"]).timestamp() * 1_000_000) * 2
    return Message(row["request_id"], row["chat_id"], seq, "user", "done", row["dispatched_at"],
                   input=to_input(given), source_version="bb-note-" + source)


def delivered_window(conn: sqlite3.Connection, bound: ResolvedBinding, chat_id: str, before: str,
                     *, limit: int, epoch: str | None = None) -> list[Message]:
    """Visible pairs, including only answers already delivered at the time of this question."""
    rows = conn.execute(
        "SELECT * FROM bb_chat_turn_inputs WHERE chat_id = ? AND answer_id IS NOT NULL "
        "AND dispatched_at < ? AND completed_at <= ? ORDER BY dispatched_at DESC, id DESC LIMIT ?",
        (chat_id, before, before, limit),
    ).fetchall()
    history: list[Message] = []
    for row in rows:
        if (epoch is not None and row["learning_epoch"] != epoch) or bound.at_grant(conn, row) is None:
            # Do not join two parts of a discussion across a permission boundary.
            break
        try:
            question = receipt_question(row)
        except ValueError:
            log.warning("Cannot use a prior turn with malformed receipt metadata")
            break
        answer = Message(row["answer_id"], chat_id, question.seq + 1, "assistant", "done",
                         row["completed_at"], (TextPart(""),), reply_to=question.id)
        history.extend((answer, question))
    history.reverse()
    return history


def turn_memory(bindings: BbChatBindings, thread: BbThread, given: BbSourceInput,
                me: BbMeEdits | None, include: Callable[[str], bool], *,
                available_bytes: int | None = None,
                bound: ResolvedBinding | None = None) -> Personalization:
    """One checked snapshot for both parts. Ranking never runs inside a library transaction."""
    from .bb_setup_mode import is_setup

    kb = bindings.kb
    with memory_access(kb) as access:
        state = access.state
        setup = is_setup(given)
        profile = ""
        represented: tuple[str, ...] = ()
        epoch = None
        if not setup and state is not None and me is not None and state.controls.enabled:
            prior: list[Message] = []
            if given.selection is not None:
                with kb.db.read() as conn:
                    current = bound or bindings.resolve(conn, thread)
                    prior = delivered_window(conn, current, thread.chat_id, material_timestamp(),
                                             limit=me.history_limit)
            projection = me.render(state, thread.chat_id, given, study=StudyStore(kb.db).block,
                                   available_bytes=available_bytes, prior=prior, admitted=access.admitted)
            profile = me.inline_profile(projection)
            represented = tuple(state.entries[key][-1].text for key, _ in projection.included)
            epoch = state.controls.epoch
        with kb.db.read() as conn:
            allowed = bound or bindings.resolve(conn, thread)
            version = access.dispatch_version(conn)
            memory = ""
            if (not setup and allowed.sources is None and access.enabled(conn)
                    and (access.legacy or me is not None)):
                memory = memory_block(
                    conn, allowed.binding.library_id, datetime.now().date().isoformat(), given.text,
                    whole=True, chat_id=thread.chat_id, known=represented,
                    excluded=access.hidden_personal(thread.chat_id),
                    with_cases=allowed.binding.scope.kind != "topic", include=include,
                )
        return Personalization(profile, memory, version, epoch)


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
    with memory_access(bindings.kb, protect=True) as access, bindings.kb.db.write() as connection:
        sources = bindings.resolve(connection, request).sources
        remember = access.enabled(connection)
        for item in request.answers:
            if item.question and item.asked_at:
                note = from_agent(connection, request.chat_id, item.question)
                record_question(connection, request.chat_id, item.request_id,
                                item.asked_at.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
                                "" if note else item.question, remember=remember and not note)
    _keep(bindings, request.chat_id, sources,
          [(item.request_id, item.text) for item in request.answers if item.text],
          whole_chat=not request.partial)
    if request.whole and not request.partial:
        with bindings.kb.db.write() as connection:
            mark_read(connection, request.chat_id)
