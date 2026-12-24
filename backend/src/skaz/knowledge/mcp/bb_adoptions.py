"""One-time approval to attach a new BB thread to a scoped SKAZ metadata shell."""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from typing import Annotated, cast

from pydantic import Field, TypeAdapter

from ..agents.engine import EngineId
from ..chats.model import Chat
from ..chats.store import ChatRepository
from ..errors import KnowledgeError, LibraryUnavailable, NotFound
from ..ids import new_id, utc_now
from ..permissions.search_rules import ChatRules
from ..service import KnowledgeService
from .bb_models import ExploreSources, FindingSources, ProviderId, SessionSources, TopicSources

AdoptionScope = Annotated[SessionSources | FindingSources | TopicSources | ExploreSources,
                          Field(discriminator="kind")]
_SCOPE: TypeAdapter[AdoptionScope] = TypeAdapter(AdoptionScope)


@dataclass(frozen=True)
class BbAdoption:
    title: str
    scope: AdoptionScope
    provider_id: ProviderId
    model: str | None
    effort: str | None


def active_library_id(kb: KnowledgeService) -> str:
    view = kb.view()
    if view.state != "ready" or view.library_id is None or view.indexing:
        raise LibraryUnavailable("The current SKAZ library is unavailable.")
    return view.library_id


def pending_adoption(connection: sqlite3.Connection, chat_id: str, library_id: str) -> BbAdoption | None:
    row = cast(sqlite3.Row | None, connection.execute(
        "SELECT c.title, c.recording_material_id, c.engine, c.model, c.effort, a.scope "
        "FROM bb_chat_adoptions a "
        "JOIN chat_threads c ON c.id = a.chat_id "
        "WHERE a.chat_id = ? AND a.library_id = ? "
        "AND NOT EXISTS (SELECT 1 FROM chat_messages m WHERE m.chat_id = c.id) "
        "AND NOT EXISTS (SELECT 1 FROM bb_chat_bindings b WHERE b.chat_id = c.id)",
        (chat_id, library_id),
    ).fetchone())
    if row is None:
        return None
    scope = _SCOPE.validate_json(row["scope"])
    if scope.kind == "session" and row["recording_material_id"] != scope.material_id:
        return None
    if scope.kind == "finding" and connection.execute(
        "SELECT 1 FROM explore_findings WHERE id = ? "
        "AND json_extract(details_json, '$.bb_discuss_chat_id') = ?",
        (scope.finding_id, chat_id),
    ).fetchone() is None:
        return None
    if scope.kind == "topic" and connection.execute(
        "SELECT 1 FROM explore_topics WHERE id = ? AND chat_id = ?", (scope.topic_id, chat_id),
    ).fetchone() is None:
        return None
    providers: dict[str, ProviderId] = {
        "codex": "codex", "hermes": "acp-hermes-agent", "opencode": "acp-opencode",
    }
    if row["engine"] not in providers:
        return None
    return BbAdoption(title=row["title"], scope=scope, provider_id=providers[row["engine"]],
                      model=row["model"], effort=row["effort"])


def insert_shell(connection: sqlite3.Connection, library_id: str, scope: AdoptionScope, *,
                 title: str, engine: EngineId, folder_id: str | None,
                 search_rules: ChatRules | None = None) -> Chat:
    now = utc_now()
    chat = Chat(
        id=new_id("chat"), title=title, title_auto=False, pinned=False, engine=engine,
        model=None, effort=None,
        recording_material_id=scope.material_id if scope.kind == "session" else None,
        folder_ids=(folder_id,) if folder_id is not None else (), unread=False, last_preview="",
        created_at=now, updated_at=now,
    )
    ChatRepository.insert(connection, chat, search_rules=search_rules)
    connection.execute(
        "INSERT INTO bb_chat_adoptions (chat_id, library_id, scope) VALUES (?, ?, ?)",
        (chat.id, library_id, _SCOPE.dump_json(scope).decode("utf-8")),
    )
    return chat


def recording_shell(kb: KnowledgeService, material_id: str, title: str | None, engine: EngineId,
                    search_rules: ChatRules | None) -> Chat:
    library_id = active_library_id(kb)
    with kb.db.write() as connection:
        material = kb.material_repo.get(material_id)
        if material is None:
            raise NotFound("Material not found.")
        if material.kind != "recording":
            raise KnowledgeError("This material is not a recording.")
        return insert_shell(
            connection, library_id, SessionSources(kind="session", material_id=material.id),
            title=(title or "").strip() or material.title, engine=engine, folder_id=material.folder_id,
            search_rules=search_rules,
        )
