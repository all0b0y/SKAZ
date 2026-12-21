"""A single short reply may answer a Study source question. It never grants a tool permission."""
from __future__ import annotations

import re
import sqlite3
from datetime import datetime, timedelta
from typing import TYPE_CHECKING

from ..permissions.store import RunRef
from ..store.database import KnowledgeDatabase
from .store import BlockKind

if TYPE_CHECKING:
    from ..api.schemas_chats import KbMessageInput

_TEST = re.compile(r"\b(?:тест\w*|викторин\w*|quiz(?:zes)?|tests?)\b", re.I)
_DECK = re.compile(r"\b(?:колод\w*|карточ\w*|flashcards?|decks?)\b", re.I)
_KNOWLEDGE = re.compile(
    r"\b(?:(?:общ\w*|сво\w*|собственн\w*|мо\w*) знани\w*|(?:general|my(?: own)?) knowledge)\b", re.I,
)
_OTHER = re.compile(
    r"\b(?:или|or|либо|не|нет|not|no|без|вместо|only|mcp|tools?|web|internet|интернет\w*|"
    r"skills?|permissions?|memory|settings|install|search|"
    r"инструмент\w*|разрешени\w*|поиск\w*|настройк\w*|навык\w*|памят\w*)\b|[«»“”`\"]", re.I,
)
_YES = re.compile(r"(?:да(?:,? давай)?|давай(?:те)?|можно|yes(?:,? please)?|go ahead|sure)[.!]?", re.I)
_TTL = timedelta(minutes=10)


def pending_choice(given: KbMessageInput, answer: str) -> BlockKind | None:
    """The user requested one kind of exercise and the assistant asked exactly one source question."""
    if given.selection or given.quotes or given.mentions or given.attachments:
        return None
    if _OTHER.search(given.text) or not re.search(
        r"\b(?:сделай|создай|составь|подготовь|хочу|make|create|prepare|generate)\b", given.text, re.I,
    ):
        return None
    test, deck = _TEST.search(given.text), _DECK.search(given.text)
    if bool(test) == bool(deck):
        return None
    text = answer.strip()
    if not text.endswith("?") or text.count("?") != 1 or len(text) > 1000:
        return None
    question = re.split(r"[.!\n]", text)[-1].strip()
    question = re.sub(r"\b(?:без (?:материалов|источников)(?: (?:вашей )?библиотеки)?|"
                      r"without (?:your )?(?:library )?(?:materials|sources))\b", "", question, flags=re.I)
    if (_OTHER.search(question) or not _KNOWLEDGE.search(question)
            or (test and _DECK.search(question)) or (deck and _TEST.search(question))):
        return None
    if not re.search(r"\b(?:можно|могу|использовать|составить|сделать|создать|"
                     r"подготовить|shall|may|can|should|use|using)\b", question, re.I):
        return None
    return "test" if test else "deck"


def confirm_choice(connection: sqlite3.Connection, row: sqlite3.Row, now: str) -> str | None:
    from ..api.schemas_chats import KbMessageInput

    given = KbMessageInput.model_validate_json(row["user_input"])
    if (given.selection or given.quotes or given.mentions or given.attachments
            or not _YES.fullmatch(given.text.strip())):
        return None
    prior = connection.execute(
        "SELECT pending_study, completed_at, scope_revision FROM bb_chat_turn_inputs "
        "WHERE chat_id = ? AND dispatched_at IS NOT NULL ORDER BY dispatched_at DESC LIMIT 1",
        (row["chat_id"],),
    ).fetchone()
    if (not prior or not prior["pending_study"] or prior["scope_revision"] != row["scope_revision"]
            or prior["completed_at"] > row["composed_at"]):
        return None
    elapsed = datetime.fromisoformat(now) - datetime.fromisoformat(prior["completed_at"])
    return str(prior["pending_study"]) if timedelta() <= elapsed <= _TTL else None


def confirmed(db: KnowledgeDatabase, ref: RunRef, kind: BlockKind) -> bool:
    if ref.run_id == ref.message_id:
        return False
    with db.read() as connection:
        return connection.execute(
            "SELECT 1 FROM bb_chat_turn_inputs t JOIN bb_chat_activations a ON t.chat_id = a.chat_id "
            "AND t.request_id = a.read_message_id WHERE a.id = ? AND a.revoked = 0 AND t.chat_id = ? "
            "AND t.request_id = ? AND t.answer_id IS NULL AND t.confirmed_study = ?",
            (ref.run_id, ref.chat_id, ref.message_id, kind),
        ).fetchone() is not None
