"""Turn identity follows the BB receipt. Keep authored input, never the hidden prompt."""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
from contextlib import suppress

from pydantic import BaseModel, Field

from ..account_routes import account_revision
from ..agents.prompting import untrusted_block
from ..api.schemas_chats import KbMessageInput, KbOpenContext
from ..chats.context import BB_REPLY_CHECK, ContextBuilder
from ..chats.explore_prompt import explore_reply_check
from ..chats.history import record_question
from ..chats.model import Message, TextPart
from ..chats.resolve import MaterialReader
from ..chats.turn_context import Addition, check_hint, cost, fit, unavailable
from ..explore.calls import from_agent
from ..ids import material_timestamp
from ..me import MeError
from ..me.access import graph_store
from ..me.adapters import accept_chat
from ..me.experience import delivered
from ..memory.switch import MemoryAccess, memory_access
from ..study.bb_choice import confirm_choice, pending_choice
from .bb_bindings import BbBindingConflict, BbChatBindings, ResolvedBinding
from .bb_delivery import Delivery
from .bb_files import file_store
from .bb_history import Personalization, delivered_window, receipt_question, turn_memory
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
from .bb_setup_mode import is_setup
from .bb_sources import explicit_ids, source_revision, source_stamps, study_stamp

_CANCELLED = "cancelled"


class BbSourceWithdrawn(BbBindingConflict):
    """Preserve the source address for local review, never the earlier excerpt."""

    def __init__(self, key: str) -> None:
        super().__init__("BB_SOURCES_CHANGED")
        self.notice = unavailable(key)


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


def _tuple_hash(*parts: str) -> str:
    return _digest(json.dumps(parts, separators=(",", ":"), ensure_ascii=False))


class _Packet(BaseModel):
    """Only digests. The body of a deferred draft always predates personalisation."""

    original: str
    visible: str
    prepared: str
    account_revision: str | None = None
    study_version: str = ""
    version: str = ""
    payload: str = ""
    opened: str = ""

    def wire(self, receipt: str, text: str) -> str:
        # The prepared context and the release are distinct transport blocks. Hash both,
        # including empty context, without interpreting anything in the user's text.
        return _tuple_hash(receipt.lower(), self.visible, self.prepared, text)

    def serialize(self) -> str:
        return "v3:" + self.model_dump_json()

    @classmethod
    def read(cls, row: sqlite3.Row) -> _Packet:
        raw = row["profile_hash"]
        if not raw.startswith("v3:"):
            # An earlier client may already have exposed SQLite facts in the prefix.
            # It must recompose from turn-inputs, not replace just the final slot.
            raise BbBindingConflict("BB_RECOMPOSE_REQUIRED")
        try:
            packet = cls.model_validate_json(raw[3:])
        except ValueError as exc:
            raise BbBindingConflict("BB_RECOMPOSE_REQUIRED") from exc
        if packet.original != _tuple_hash(row["user_input"], row["open_context"]):
            raise BbBindingConflict("BB_RECOMPOSE_REQUIRED")
        return packet


def _opened_version(stamps: dict[str, str]) -> str:
    return _digest(json.dumps(stamps, sort_keys=True))


def remember_input(bindings: BbChatBindings, turn: BbCompose, text: str,
                   personal: Personalization, *, question: str | None = None,
                   expected_revision: str | None = None,
                   opened: dict[str, str] | None = None, release_bytes: int | None = None,
                   study_version: str = "") -> None:
    if not turn.request_id:
        return
    if turn.plan_change:
        # Plan edits never carry a personal block and are not questions in chat history.
        # Bind even a retry to its first account, without retaining the plan text.
        with bindings.kb.db.write() as connection:
            bindings.resolve(connection, turn)
            connection.execute(
                "INSERT INTO bb_plan_receipts (chat_id, request_id, account_revision) "
                "VALUES (?, ?, ?) ON CONFLICT(chat_id, request_id) DO NOTHING",
                (turn.chat_id, turn.request_id, account_revision(bindings.kb.data_dir)),
            )
        return
    submitted = BbSavedInput.model_validate(turn.input.model_dump()).model_dump_json(
        exclude={name for name in ("reader_anchor", "sources_revision") if getattr(turn.input, name) is None},
    )
    context = turn.input.context.model_dump_json()
    visible = question or turn.input.text
    packet = _Packet(original=_tuple_hash(submitted, context),
                     study_version=study_version,
                     prepared=_digest(text if turn.holds_profile else ""),
                     account_revision=account_revision(bindings.kb.data_dir),
                     visible=_digest(visible if visible.strip() else "Review the attached material."))
    kb = bindings.kb
    with memory_access(kb, protect=not turn.holds_profile) as access, kb.db.write() as connection:
        bound = bindings.resolve(connection, turn)
        if study_version != study_stamp(connection, turn.input):
            raise BbBindingConflict("BB_SOURCES_CHANGED")
        if not turn.holds_profile:
            if personal.version != access.dispatch_version(connection):
                raise BbBindingConflict("BB_ME_CHANGED")
            packet.version = personal.version
            packet.payload = packet.wire(turn.request_id, text)
            packet.opened = _opened_version(opened or {})
        revision = bound.grant_revision
        if expected_revision is not None and revision != expected_revision:
            raise BbBindingConflict("BB_SCOPE_CHANGED")
        stamps: dict[str, str] = {}
        if (turn.input.sources_revision and turn.input.sources_revision !=
                source_revision(connection, turn.input, kb=bindings.kb, stamps=stamps)):
            raise BbBindingConflict("BB_SOURCES_CHANGED")
        saved = connection.execute(
            "INSERT INTO bb_chat_turn_inputs "
            "(chat_id, request_id, user_input, open_context, profile_hash, scope_revision, composed_at, "
            "me_epoch, source_snapshot, source_stamps, open_stamps, release_bytes) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(chat_id, request_id) DO UPDATE SET "
            "user_input = excluded.user_input, open_context = excluded.open_context, "
            "profile_hash = excluded.profile_hash, "
            "scope_revision = CASE WHEN dispatched_at IS NULL THEN excluded.scope_revision "
            "ELSE scope_revision END, "
            "source_snapshot = CASE WHEN dispatched_at IS NULL THEN excluded.source_snapshot "
            "ELSE source_snapshot END, "
            "source_stamps = CASE WHEN dispatched_at IS NULL THEN excluded.source_stamps "
            "ELSE source_stamps END, "
            "open_stamps = excluded.open_stamps, release_bytes = excluded.release_bytes, "
            "me_epoch = excluded.me_epoch "
            "WHERE profile_hash != ? AND (dispatched_at IS NULL OR (user_input = excluded.user_input "
            "AND open_context = excluded.open_context AND answer_id IS NULL))",
            (turn.chat_id, turn.request_id, submitted, context,
             packet.serialize(), revision,
             material_timestamp(), personal.epoch, bound.snapshot_key(connection),
             json.dumps(stamps) if stamps else None, json.dumps(opened or {}), release_bytes, _CANCELLED),
        )
        if not saved.rowcount:
            raise BbBindingConflict("BB_RECEIPT_ALREADY_USED")


def cancel_input(bindings: BbChatBindings, request: BbCheckDispatch) -> bool:
    """Keep a content-free receipt. Deleting it would let a late dispatch appear to be a legacy turn."""
    with bindings.kb.db.write() as connection:
        bindings.resolve(connection, request, allow_archived=True)
        if connection.execute(
            "UPDATE bb_plan_receipts SET cancelled = 1 WHERE chat_id = ? AND request_id = ?",
            (request.chat_id, request.request_id),
        ).rowcount:
            return True
        return bool(connection.execute(
            "UPDATE bb_chat_turn_inputs SET profile_hash = ?, user_input = '{}', open_context = '{}', "
            "me_epoch = NULL, learning_epoch = NULL, pending_study = NULL, confirmed_study = NULL, "
            "source_snapshot = NULL, source_stamps = NULL, open_stamps = NULL, release_bytes = NULL "
            "WHERE chat_id = ? AND request_id = ? AND dispatched_at IS NULL AND answer_id IS NULL "
            "AND profile_hash != ?",
            (_CANCELLED, request.chat_id, request.request_id, _CANCELLED),
        ).rowcount)


def _publication_problem(conn: sqlite3.Connection, row: sqlite3.Row, bound: ResolvedBinding,
                         bindings: BbChatBindings) -> str | None:
    if row["profile_hash"] == _CANCELLED:
        return "BB_RECEIPT_CANCELLED"
    if bound.at_grant(conn, row) is None:
        return "BB_SCOPE_CHANGED"
    if row["user_input"] and '"sources_revision"' in row["user_input"]:
        saved = BbSavedInput.model_validate_json(row["user_input"])
        current: dict[str, str] = {}
        if saved.sources_revision and saved.sources_revision != source_revision(
                conn, saved, kb=bindings.kb, stamps=current, legacy=row["open_stamps"] is None):
            # Keep the exact preview check before sending. Once dispatched, deletion alone is
            # harmless, but every remaining explicit attachment must still match its preview.
            previous = json.loads(row["source_stamps"] or "{}")
            if not row["dispatched_at"] or not current.items() <= previous.items():
                return "BB_SOURCES_CHANGED"
    return None


def turn_inputs(bindings: BbChatBindings, request: BbTurnInputs) -> TurnInputs:
    params = request.chat_id, json.dumps(request.request_ids)
    with bindings.kb.db.read() as connection:
        resolved = bindings.resolve(connection, request, allow_archived=True)
        rows = connection.execute(
            "SELECT request_id, user_input, open_context, scope_revision, source_snapshot, "
            "profile_hash, answer_id, dispatched_at, source_stamps, open_stamps "
            "FROM bb_chat_turn_inputs WHERE chat_id = ? AND request_id IN (SELECT value FROM json_each(?))",
            params,
        ).fetchall()
        stale = {
            row["request_id"].lower() for row in rows if resolved.at_grant(connection, row) is None
        }
        blocked = {
            row["request_id"].lower() for row in rows if row["answer_id"] is None
            and _publication_problem(connection, row, resolved, bindings)
        }
        withheld = [key for key in request.request_ids if key.lower() in blocked]
        if request.check_only:
            present = {row["request_id"].lower() for row in rows}
            withheld.extend(key for key in request.request_ids if key.lower() not in present)
            return TurnInputs(withheld=withheld, inputs={}, contexts={}, files={}, study_ids={})
        rows = [row for row in rows if row["profile_hash"] != _CANCELLED]
        inputs = {}
        for row in rows:
            key = row["request_id"].lower()
            saved = BbSavedInput.model_validate_json(row["user_input"])
            # Electron may rebuild a held v8 message after updating. Only translate a fingerprint
            # that just passed the original receipt and grant checks, without rewriting the journal.
            if (row["open_stamps"] is None and saved.sources_revision and not row["dispatched_at"]
                    and key not in blocked):
                saved.sources_revision = source_revision(connection, saved, kb=bindings.kb)
            inputs[key] = saved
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
        for item_id in inputs[row["request_id"].lower()].attachments:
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
        inputs={key: inputs[key.lower()] for key in matches},
        contexts={key: KbOpenContext.model_validate_json(row["open_context"])
                  for key, row in matches.items()},
    )


def guard_dispatch(connection: sqlite3.Connection, bindings: BbChatBindings, chat_id: str, receipt: str,
                   bound: ResolvedBinding, access: MemoryAccess, *, start: bool,
                   payload_hash: str | None = None, acknowledged: bool = False) -> None:
    """Both automatic queue dispatch and Send now must compare the actual profile to the current one."""
    row = connection.execute(
        "SELECT * FROM bb_chat_turn_inputs WHERE chat_id = ? AND request_id = ?",
        (chat_id, receipt),
    ).fetchone()
    if row is None:
        plan = connection.execute(
            "SELECT account_revision, cancelled FROM bb_plan_receipts WHERE chat_id = ? AND request_id = ?",
            (chat_id, receipt),
        ).fetchone()
        if plan is not None:
            if plan["cancelled"]:
                raise BbBindingConflict("BB_RECEIPT_CANCELLED")
            if plan["account_revision"] != account_revision(bindings.kb.data_dir):
                raise BbBindingConflict("BB_ACCOUNT_CHANGED")
            if payload_hash not in (None, _digest(None)):
                raise BbBindingConflict("BB_ME_CHANGED")
            return
        # An older client may send a receipt without a saved question. A legacy queue with an
        # embedded personal block cannot establish a fresh authorization.
        if payload_hash is not None and account_revision(bindings.kb.data_dir) is not None:
            raise BbBindingConflict("BB_ACCOUNT_CHANGED")
        if not start or payload_hash not in (None, _digest(None)):
            raise BbBindingConflict("BB_ME_CHANGED")
        return
    problem = _publication_problem(connection, row, bound, bindings)
    if problem:
        raise BbBindingConflict(problem)
    packet = _Packet.read(row)
    if row["dispatched_at"] is None and packet.account_revision != account_revision(bindings.kb.data_dir):
        raise BbBindingConflict("BB_ACCOUNT_CHANGED")
    if row["answer_id"] is not None:
        raise BbBindingConflict("BB_RECEIPT_ALREADY_USED")
    if not packet.payload:
        if start or payload_hash is not None:
            raise BbBindingConflict("BB_ME_CHANGED")
        return
    # Only the trusted post-send acknowledgement from Electron has no payload. The
    # plugin's pre-send callback must always prove which queue item it will send.
    if start and not acknowledged and payload_hash is None:
        raise BbBindingConflict("BB_ME_CHANGED")
    if packet.version != access.dispatch_version(connection) or payload_hash not in (None, packet.payload):
        raise BbBindingConflict("BB_ME_CHANGED")
    if packet.study_version != study_stamp(connection, _saved_input(row)):
        raise BbBindingConflict("BB_SOURCES_CHANGED")
    if packet.opened:
        opened = set(json.loads(row["open_stamps"] or "{}"))
        current = source_stamps(connection, bindings.kb, opened)
        if packet.opened != _opened_version(current):
            raise BbBindingConflict("BB_SOURCES_CHANGED")
    me_epoch = learn = None
    if access.state is not None and access.state.controls.enabled and not is_setup(_saved_input(row)):
        me_epoch = access.state.controls.epoch
        learn = access.state.controls.learning_epoch("chat")
    if start and row["dispatched_at"] is None:
        now = material_timestamp()
        confirmed = confirm_choice(connection, row, now)
        connection.execute(
            "UPDATE bb_chat_turn_inputs SET dispatched_at = ?, me_epoch = ?, learning_epoch = ?, "
            "confirmed_study = ? "
            "WHERE id = ? AND dispatched_at IS NULL", (now, me_epoch, learn, confirmed, row["id"]),
        )
        text = _saved_input(row).text
        note = from_agent(connection, chat_id, text)
        record_question(connection, chat_id, row["request_id"], now, "" if note else text,
                        remember=not note and access.enabled(connection))


def check_dispatch(bindings: BbChatBindings, request: BbCheckDispatch,
                   payload_hash: str | None = None) -> None:
    kb = bindings.kb
    with memory_access(kb, protect=True) as access, kb.db.read() as connection:
        bound = bindings.resolve(connection, request)
        guard_dispatch(connection, bindings, request.chat_id, request.request_id,
                       bound, access, start=False, payload_hash=payload_hash)


def _saved_input(row: sqlite3.Row) -> BbSourceInput:
    return BbSourceInput.model_validate_json(row["user_input"]).model_copy(update={
        "context": KbOpenContext.model_validate_json(row["open_context"]),
    })


def reply_check(scope: BindingScope) -> str:
    """The last thing the agent reads with every message."""
    if scope.kind not in ("topic", "explore"):
        return BB_REPLY_CHECK
    return explore_reply_check("specialist" if scope.kind == "topic" else "main")


def _replacements(bindings: BbChatBindings, connection: sqlite3.Connection, row: sqlite3.Row,
                  bound: ResolvedBinding, saved: BbSourceInput) -> list[Addition]:
    earlier = json.loads(row["open_stamps"] or "{}")
    if row["open_stamps"] is None and not is_setup(saved):
        # A legacy queue has no version for its implicit context. Re-send the current authorized
        # source instead of relying on a possibly stale excerpt embedded by an earlier release.
        context = saved.context
        chosen = explicit_ids(saved)
        earlier = {key: "" for key in (context.open_page_id, context.open_material_id)
                   if key and key not in chosen and re.fullmatch(r"[a-zA-Z0-9_-]+", key)}
    if not earlier:
        return []
    allowed = {key for key in earlier if bound.sources is None or bound.sources.allows(key)}
    current = source_stamps(connection, bindings.kb, allowed)
    reader = MaterialReader(bindings.kb, bindings.text_layer, cache=bindings.materials)
    builder = ContextBuilder(bindings.kb, reader, bindings.study)
    changes = []
    for key, old in earlier.items():
        if current.get(key) == old:
            continue
        page = key == saved.context.open_page_id
        label = "page" if page else "material"
        body = builder.opened(key, page=page) if key in current else None
        if body:
            notice = f"This replaces the previous open {label} {key}."
            # Do not let source text impersonate a profile envelope.
            body = body.replace("<skaz_me_turn>", "‹skaz_me_turn›")
            changes.append(Addition(notice + "\n" + untrusted_block("updated " + label, body),
                                    f"Open {label} {key} changed. Read it again."))
        else:
            # The original excerpt is still in the prepared prefix. An instruction asking
            # a provider to disregard it cannot revoke access to its bytes.
            raise BbSourceWithdrawn(key)
    return changes


def render_release(bindings: BbChatBindings, thread: BbThread, given: BbSourceInput,
                   me: BbMeEdits | None, delivery: Delivery, scope: BindingScope, room: int | None,
                   *, parts: tuple[Addition, ...] = (),
                   bound: ResolvedBinding | None = None) -> tuple[str, Personalization]:
    """Both send paths reserve source corrections and a reply check before fitting whole rules."""
    free = None if room is None else room - sum(cost(part.short) for part in parts)
    check = check_hint(free)
    if free is not None and free < cost(check):
        raise BbBindingConflict("BB_CONTEXT_LIMIT")
    replacement = fit(parts, None if room is None else room - cost(check))
    left = None if room is None else room - sum(map(cost, replacement)) - cost(check)
    personal = turn_memory(bindings, thread, given, me, delivery.memory_line, bound=bound,
                           available_bytes=None if left is None else max(0, left - 2))
    # Give explicit rules priority while preserving the established transport order.
    profile, memory, hint = fit((Addition(personal.profile), Addition(personal.memory),
                                 Addition(reply_check(scope), check)),
                                None if left is None else left + cost(check))
    if not memory:
        delivery.omit("memory")
    return "\n\n".join(filter(None, (*replacement, memory, profile, hint))), personal


def materialize_profile(bindings: BbChatBindings, thread: BbThread, receipt: str,
                        me: BbMeEdits | None) -> str:
    """Read only the verified receipt's original input and the current profile, never an old prompt."""
    kb = bindings.kb
    with kb.db.read() as connection:
        bound = bindings.resolve(connection, thread)
        row = connection.execute(
            "SELECT * FROM bb_chat_turn_inputs WHERE chat_id = ? AND request_id = ?",
            (thread.chat_id, receipt),
        ).fetchone()
        if row is None or row["answer_id"] is not None or row["dispatched_at"] is not None:
            raise BbBindingConflict("BB_RECEIPT_ALREADY_USED")
        problem = _publication_problem(connection, row, bound, bindings)
        if problem:
            raise BbBindingConflict(problem)
        effective = bound.at_grant(connection, row)
        if effective is None:
            raise BbBindingConflict("BB_SCOPE_CHANGED")
        packet = _Packet.read(row)
        if packet.account_revision != account_revision(kb.data_dir):
            raise BbBindingConflict("BB_ACCOUNT_CHANGED")
        saved = _saved_input(row)
        opened = set(json.loads(row["open_stamps"] or "{}"))
        packet.opened = _opened_version(source_stamps(connection, kb, opened))
        parts = _replacements(bindings, connection, row, effective, saved)
    delivery = bindings.deliveries.release(thread.chat_id, thread.thread_id, receipt)
    text, personal = render_release(bindings, thread, saved, me, delivery, bound.binding.scope,
                                    row["release_bytes"], parts=tuple(parts), bound=effective)
    packet.payload = packet.wire(receipt, text)
    packet.version = personal.version
    # Acquire in the same order as source deletion and commit only if the exact draft
    # survived selection. A cancelled/replaced receipt cannot be revived by a late ranker.
    with memory_access(kb, protect=True) as access, kb.db.transaction() as connection:
        bound = bindings.resolve(connection, thread)
        updated = connection.execute(
            "UPDATE bb_chat_turn_inputs SET profile_hash = ?, me_epoch = ? "
            "WHERE id = ? AND profile_hash = ? AND dispatched_at IS NULL AND answer_id IS NULL",
            (packet.serialize(), personal.epoch, row["id"], row["profile_hash"]),
        )
        if not updated.rowcount:
            raise BbBindingConflict("BB_RECEIPT_ALREADY_USED")
        guard_dispatch(connection, bindings, thread.chat_id, receipt, bound, access, start=False)
    bindings.deliveries.stage(thread.chat_id, receipt, delivery)
    return text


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
        problem = _publication_problem(connection, row, bound, bindings)
        if problem:
            raise BbBindingConflict(problem)
        if row["answer_id"] is not None or connection.execute(
            "SELECT 1 FROM bb_chat_turn_inputs WHERE chat_id = ? AND answer_id = ?",
            (request.chat_id, request.answer_id),
        ).fetchone():
            raise BbBindingConflict("BB_RECEIPT_ALREADY_USED")
        prior = (delivered_window(connection, bound, request.chat_id, row["dispatched_at"],
                                  limit=BbMeEdits.history_limit, epoch=row["learning_epoch"])
                 if row["learning_epoch"] else [])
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
        question = receipt_question(row)
        accept_chat(graph, question, prior, epoch)
        answer = Message(request.answer_id, request.chat_id, question.seq + 1, "assistant", "done",
                         stamp, (TextPart(request.text),), reply_to=question.id)
        attempt = delivered(question, answer, epoch)
        if attempt is not None:
            graph.record_reply(attempt)
