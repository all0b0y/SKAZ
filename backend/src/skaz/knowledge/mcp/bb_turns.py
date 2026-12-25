"""Turn identity follows the BB receipt. Keep authored input, never the hidden prompt."""
from __future__ import annotations

import hashlib
import json
import sqlite3
from contextlib import suppress

from pydantic import BaseModel, Field

from ..api.chats import to_input
from ..api.schemas_chats import KbMessageInput, KbOpenContext, KbSend
from ..chats.context import BB_REPLY_CHECK
from ..chats.explore_prompt import explore_reply_check
from ..chats.history import record_question
from ..chats.model import Message, TextPart
from ..explore.calls import from_agent
from ..ids import material_timestamp
from ..me import MeError
from ..me.access import graph_store
from ..me.adapters import accept_chat
from ..me.experience import delivered
from ..memory.switch import memory_enabled
from ..study.bb_choice import confirm_choice, pending_choice
from .bb_bindings import BbBindingConflict, BbChatBindings
from .bb_files import file_store
from .bb_me import BbMeEdits
from .bb_models import (
    BbCheckDispatch,
    BbComplete,
    BbCompose,
    BbSavedInput,
    BbSourceInput,
    BbThread,
    BbTurnInputs,
    BindingScope,
)
from .bb_sources import source_revision

# Earlier receipts always contain a SHA-256 value. An unrendered turn must not pass as an empty one.
_DEFERRED = "deferred"
_CANCELLED = "cancelled"


class TurnFile(BaseModel):
    id: str
    name: str


class TurnInputs(BaseModel):
    withheld: list[str] = Field(default_factory=list, exclude_if=lambda values: not values)
    changed: list[str] = Field(default_factory=list, exclude_if=lambda values: not values)
    inputs: dict[str, BbSavedInput]
    contexts: dict[str, KbOpenContext]
    study_ids: dict[str, list[str]]
    files: dict[str, list[TurnFile]]


def _digest(profile: str | None) -> str:
    return hashlib.sha256((profile or "").encode()).hexdigest()


def remember_input(bindings: BbChatBindings, turn: BbCompose, profile: str | None,
                   epoch: str | None, *, expected_revision: str | None = None) -> None:
    if not turn.request_id or turn.plan_change:
        return
    submitted = BbSavedInput.model_validate(turn.input.model_dump()).model_dump_json(
        exclude={name for name in ("reader_anchor", "sources_revision") if getattr(turn.input, name) is None},
    )
    context = turn.input.context.model_dump_json()
    with bindings.kb.db.write() as connection:
        revision = bindings.resolve(connection, turn).grant_revision
        if expected_revision is not None and revision != expected_revision:
            raise BbBindingConflict("BB_SCOPE_CHANGED")
        if (turn.input.sources_revision
                and turn.input.sources_revision != source_revision(connection, turn.input)):
            raise BbBindingConflict("BB_SOURCES_CHANGED")
        saved = connection.execute(
            "INSERT INTO bb_chat_turn_inputs "
            "(chat_id, request_id, user_input, open_context, profile_hash, scope_revision, composed_at, "
            "me_epoch) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(chat_id, request_id) DO UPDATE SET "
            "user_input = excluded.user_input, open_context = excluded.open_context, "
            "profile_hash = excluded.profile_hash, scope_revision = excluded.scope_revision, "
            "me_epoch = excluded.me_epoch "
            "WHERE profile_hash != ? AND (dispatched_at IS NULL OR (user_input = excluded.user_input "
            "AND open_context = excluded.open_context AND answer_id IS NULL))",
            (turn.chat_id, turn.request_id, submitted, context,
             _DEFERRED if turn.defer_profile else _digest(profile), revision,
             material_timestamp(), epoch, _CANCELLED),
        )
        if not saved.rowcount:
            raise BbBindingConflict("BB_RECEIPT_ALREADY_USED")


def cancel_input(bindings: BbChatBindings, request: BbCheckDispatch) -> bool:
    """Keep a content-free receipt. Deleting it would let a late dispatch appear to be a legacy turn."""
    with bindings.kb.db.write() as connection:
        bindings.resolve(connection, request, allow_archived=True)
        return bool(connection.execute(
            "UPDATE bb_chat_turn_inputs SET profile_hash = ?, user_input = '{}', open_context = '{}', "
            "me_epoch = NULL, learning_epoch = NULL, pending_study = NULL, confirmed_study = NULL "
            "WHERE chat_id = ? AND request_id = ? AND dispatched_at IS NULL AND answer_id IS NULL "
            "AND profile_hash != ?",
            (_CANCELLED, request.chat_id, request.request_id, _CANCELLED),
        ).rowcount)


def _publication_problem(conn: sqlite3.Connection, row: sqlite3.Row, revision: str) -> str | None:
    if row["profile_hash"] == _CANCELLED:
        return "BB_RECEIPT_CANCELLED"
    if row["scope_revision"] != revision:
        return "BB_SCOPE_CHANGED"
    if row["user_input"] and '"sources_revision"' in row["user_input"]:
        saved = BbSavedInput.model_validate_json(row["user_input"])
        if saved.sources_revision and saved.sources_revision != source_revision(conn, saved):
            return "BB_SOURCES_CHANGED"
    return None


def turn_inputs(bindings: BbChatBindings, request: BbTurnInputs) -> TurnInputs:
    params = request.chat_id, json.dumps(request.request_ids)
    with bindings.kb.db.read() as connection:
        resolved = bindings.resolve(connection, request, allow_archived=True)
        rows = connection.execute(
            "SELECT request_id, user_input, open_context, scope_revision, profile_hash, answer_id "
            "FROM bb_chat_turn_inputs WHERE chat_id = ? AND request_id IN (SELECT value FROM json_each(?))",
            params,
        ).fetchall()
        stale = {
            row["request_id"].lower() for row in rows if row["scope_revision"] != resolved.grant_revision
        }
        blocked = {
            row["request_id"].lower() for row in rows if row["answer_id"] is None
            and _publication_problem(connection, row, resolved.grant_revision)
        }
        withheld = [key for key in request.request_ids if key.lower() in blocked]
        if request.check_only:
            present = {row["request_id"].lower() for row in rows}
            withheld.extend(key for key in request.request_ids if key.lower() not in present)
            return TurnInputs(withheld=withheld, inputs={}, contexts={}, files={}, study_ids={})
        rows = [row for row in rows if row["profile_hash"] != _CANCELLED]
        blocks = connection.execute(
            "SELECT id, message_id FROM study_blocks WHERE chat_id = ? AND message_id COLLATE NOCASE "
            "IN (SELECT value FROM json_each(?)) ORDER BY created_at",
            params,
        ).fetchall()
        # Resolve display names in the current library. Never cache a filename after removal.
        attachments = connection.execute(
            "SELECT t.request_id, m.id, m.title, CASE WHEN json_valid(m.origin) THEN "
            "json_extract(m.origin, '$.file_name') END AS file_name FROM bb_chat_turn_inputs t "
            "JOIN json_each(t.user_input, '$.attachments') file JOIN materials m ON m.id = file.value "
            "JOIN material_access a ON a.id = m.id WHERE t.chat_id = ? "
            "AND t.request_id IN (SELECT value FROM json_each(?)) ORDER BY t.id, file.key",
            params,
        ).fetchall()
    records = {row["request_id"].lower(): row for row in rows}
    matches = {key: records[key.lower()] for key in request.request_ids if key.lower() in records}
    files: dict[str, list[TurnFile]] = {}
    for item in attachments:
        if resolved.sources is not None and not resolved.sources.allows(item["id"]):
            continue
        name = item["file_name"] if isinstance(item["file_name"], str) else ""
        basename = name.replace("\\", "/").rsplit("/", 1)[-1].strip()
        files.setdefault(item["request_id"].lower(), []).append(
            TurnFile(id=item["id"], name=basename or item["title"]),
        )
    store_of_files = file_store(bindings.kb)
    for row in rows:
        for item_id in BbSavedInput.model_validate_json(row["user_input"]).attachments:
            if (sent := store_of_files.get(item_id)) is not None:
                files.setdefault(row["request_id"].lower(), []).append(TurnFile(id=sent.id, name=sent.name))
    ids: dict[str, list[str]] = {}
    if blocks:
        from ..study.store import StudyStore
        from .bb_study_access import visible_block

        store = StudyStore(bindings.kb.db)
        for block in blocks:
            if visible_block(bindings.kb, resolved, store.block(block["id"])):
                ids.setdefault(block["message_id"].lower(), []).append(block["id"])
    return TurnInputs(
        withheld=withheld,
        changed=[k for k in request.request_ids if k.lower() in stale],
        files={key: files[key.lower()] for key in matches if key.lower() in files},
        study_ids={key: ids[key.lower()] for key in matches if key.lower() in ids},
        inputs={key: BbSavedInput.model_validate_json(row["user_input"]) for key, row in matches.items()},
        contexts={key: KbOpenContext.model_validate_json(row["open_context"])
                  for key, row in matches.items()},
    )


def guard_dispatch(connection: sqlite3.Connection, bindings: BbChatBindings, chat_id: str, receipt: str,
                   scope_revision: str, *, start: bool, payload_hash: str | None = None) -> None:
    """Both automatic queue dispatch and Send now must compare the actual profile to the current one."""
    row = connection.execute(
        "SELECT * FROM bb_chat_turn_inputs WHERE chat_id = ? AND request_id = ?",
        (chat_id, receipt),
    ).fetchone()
    if row is None:
        # An older client may send a receipt without a saved question. A legacy queue with an
        # embedded personal block cannot establish a fresh authorization.
        if not start or payload_hash not in (None, _digest(None)):
            raise BbBindingConflict("BB_ME_CHANGED")
        return
    problem = _publication_problem(connection, row, scope_revision)
    if problem:
        raise BbBindingConflict(problem)
    if row["profile_hash"] == _DEFERRED:
        if start or payload_hash is not None:
            raise BbBindingConflict("BB_ME_CHANGED")
        return
    me_epoch = learn = None
    graph = graph_store(bindings.kb)
    if graph is not None:
        with suppress(MeError):
            state = graph.open()
            me_epoch = state.controls.epoch if state.controls.enabled else None
            learn = state.controls.learning_epoch("chat")
    # Graph revocations rotate the epoch. Unrelated learning may add new observations while
    # another message is queued. It must not invalidate the existing, still-authorized receipt.
    stale = row["profile_hash"] != _digest(None) and (not me_epoch or row["me_epoch"] != me_epoch)
    if stale or payload_hash not in (None, row["profile_hash"]):
        raise BbBindingConflict("BB_ME_CHANGED")
    if start and row["dispatched_at"] is None:
        now = material_timestamp()
        confirmed = confirm_choice(connection, row, now)
        connection.execute(
            "UPDATE bb_chat_turn_inputs SET dispatched_at = ?, me_epoch = ?, learning_epoch = ?, "
            "confirmed_study = ? "
            "WHERE id = ? AND dispatched_at IS NULL", (now, me_epoch, learn, confirmed, row["id"]),
        )
        text = _saved_input(row).text
        record_question(connection, chat_id, row["request_id"], now, text,
                        remember=memory_enabled(bindings.kb) and not from_agent(connection, chat_id, text))


def check_dispatch(bindings: BbChatBindings, request: BbCheckDispatch,
                   payload_hash: str | None = None) -> None:
    with bindings.kb.db.read() as connection:
        bound = bindings.resolve(connection, request)
        guard_dispatch(connection, bindings, request.chat_id, request.request_id,
                       bound.grant_revision, start=False, payload_hash=payload_hash)


def _saved_input(row: sqlite3.Row) -> KbSend:
    return BbSourceInput.model_validate_json(row["user_input"]).model_copy(update={
        "context": KbOpenContext.model_validate_json(row["open_context"]),
    })


def reply_check(scope: BindingScope) -> str:
    """The last thing the agent reads with every message."""
    if scope.kind not in ("topic", "explore"):
        return BB_REPLY_CHECK
    return explore_reply_check("specialist" if scope.kind == "topic" else "main")


def materialize_profile(bindings: BbChatBindings, thread: BbThread, receipt: str,
                        me: BbMeEdits | None) -> str:
    """Read only the verified receipt's original input and the current profile, never an old prompt."""
    with bindings.kb.db.write() as connection:
        bound = bindings.resolve(connection, thread)
        row = connection.execute(
            "SELECT * FROM bb_chat_turn_inputs WHERE chat_id = ? AND request_id = ?",
            (thread.chat_id, receipt),
        ).fetchone()
        if row is None or row["answer_id"] is not None:
            raise BbBindingConflict("BB_RECEIPT_ALREADY_USED")
        if row["profile_hash"] == _CANCELLED:
            raise BbBindingConflict("BB_RECEIPT_CANCELLED")
        if row["scope_revision"] != bound.grant_revision:
            raise BbBindingConflict("BB_SCOPE_CHANGED")
        profile, epoch = me.profile(thread.chat_id, _saved_input(row)) if me else (None, None)
        connection.execute(
            "UPDATE bb_chat_turn_inputs SET profile_hash = ?, me_epoch = ? WHERE id = ?",
            (_digest(profile), epoch, row["id"]),
        )
        guard_dispatch(connection, bindings, thread.chat_id, receipt, bound.grant_revision, start=False)
        return "\n\n".join(part for part in (profile, reply_check(bound.binding.scope)) if part)


def _question(row: sqlite3.Row) -> Message:
    given = _saved_input(row)
    return Message(row["request_id"], row["chat_id"], row["id"] * 2, "user", "done",
                   row["dispatched_at"], input=to_input(given))


def complete_turn(bindings: BbChatBindings, request: BbComplete) -> None:
    """Only Electron's confirmed final answer can teach Me. ``bb_history`` keeps its text for later chats."""
    with bindings.kb.db.write() as connection:
        bound = bindings.resolve(connection, request)
        row = connection.execute(
            "SELECT * FROM bb_chat_turn_inputs WHERE chat_id = ? AND request_id = ?",
            (request.chat_id, request.request_id),
        ).fetchone()
        if row is None or row["dispatched_at"] is None:
            raise BbBindingConflict("BB_UNKNOWN_RECEIPT")
        if row["answer_id"] == request.answer_id:
            return
        problem = _publication_problem(connection, row, bound.grant_revision)
        if problem:
            raise BbBindingConflict(problem)
        if row["answer_id"] is not None or connection.execute(
            "SELECT 1 FROM bb_chat_turn_inputs WHERE chat_id = ? AND answer_id = ?",
            (request.chat_id, request.answer_id),
        ).fetchone():
            raise BbBindingConflict("BB_RECEIPT_ALREADY_USED")
        history = connection.execute(
            "SELECT * FROM bb_chat_turn_inputs WHERE chat_id = ? AND completed_at IS NOT NULL "
            "AND learning_epoch = ? AND dispatched_at < ? ORDER BY completed_at DESC LIMIT 8",
            (request.chat_id, row["learning_epoch"], row["dispatched_at"]),
        ).fetchall()
        stamp = material_timestamp()
        pending = pending_choice(KbMessageInput.model_validate_json(row["user_input"]), request.text)
        connection.execute("UPDATE bb_chat_turn_inputs SET answer_id = ?, completed_at = ?, "
                           "pending_study = ? WHERE id = ?", (request.answer_id, stamp, pending, row["id"]))
    graph = graph_store(bindings.kb)
    epoch = row["learning_epoch"]
    if graph is None or not epoch:
        return
    with suppress(MeError):
        if graph.open().controls.learning_epoch("chat") != epoch:
            return
        prior: list[Message] = []
        for old in reversed(history):
            question = _question(old)
            prior.append(question)
            prior.append(Message(old["answer_id"], request.chat_id, question.seq + 1, "assistant", "done",
                                 old["completed_at"], (TextPart(""),), reply_to=question.id))
        question = _question(row)
        accept_chat(graph, question, prior, epoch)
        answer = Message(request.answer_id, request.chat_id, question.seq + 1, "assistant", "done",
                         stamp, (TextPart(request.text),), reply_to=question.id)
        attempt = delivered(question, answer, epoch)
        if attempt is not None:
            graph.record_reply(attempt)
