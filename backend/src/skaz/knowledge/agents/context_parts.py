"""Approximate context additions. No prompts, results or tool arguments enter storage."""
from __future__ import annotations

import logging
import sqlite3
from collections.abc import Mapping
from typing import Literal

from ..errors import KnowledgeError
from ..ids import utc_now
from ..skills import SKILL_READER
from ..store.database import KnowledgeDatabase
from .library_reads import LIBRARY_READS

ContextKind = Literal["materials", "wiki", "web", "skills"]
log = logging.getLogger(__name__)


def tool_kind(name: str) -> ContextKind | None:
    if name in {"skaz_read_page", "skaz_wiki_index"}:
        return "wiki"
    if name in LIBRARY_READS or name in {"skaz_read_file", "skaz_topics", "skaz_topic_paper",
                                         "skaz_ask_specialist"}:
        return "materials"
    if name in {"skaz_web_search", "skaz_web_read", "skaz_science_search"}:
        return "web"
    if name in {SKILL_READER, "skaz_answer_blocks"}:
        return "skills"
    return None


def add_characters(connection: sqlite3.Connection, chat_id: str, parts: Mapping[ContextKind, int]) -> None:
    """Atomic even for parallel tool calls. A late result must not recreate a deleted chat's rows."""
    connection.executemany(
        "INSERT INTO chat_context_parts(chat_id, kind, characters, updated_at) "
        "SELECT id, ?, ?, ? FROM chat_threads WHERE id = ? "
        "ON CONFLICT(chat_id, kind) DO UPDATE SET "
        "characters = characters + excluded.characters, updated_at = excluded.updated_at",
        [(kind, size, utc_now(), chat_id) for kind, size in parts.items() if size > 0],
    )


def record_context(db: KnowledgeDatabase, chat_id: str, parts: Mapping[ContextKind, int]) -> None:
    try:
        with db.write() as connection:
            add_characters(connection, chat_id, parts)
    except (KnowledgeError, sqlite3.Error):
        # As with agent_usage, a failed measurement cannot break a chat or log its content.
        log.warning("Could not save chat context counts.")
