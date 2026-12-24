"""Durable BB chat bindings and derived, library-checked source scopes."""
from __future__ import annotations

import hashlib
import json
import secrets
import sqlite3
from dataclasses import dataclass, replace
from typing import cast

from pydantic import TypeAdapter

from ..agents.engine import EngineId
from ..chats.model import Chat
from ..chats.store import ChatRepository
from ..errors import NotFound
from ..explore.discuss import discuss_badge, discuss_state
from ..explore.topic_rules import live_topic
from ..ids import utc_now
from ..permissions.search_rules import ChatRules, SearchRulesStore
from ..permissions.source_scope import SourceScope, scope_of
from ..service import KnowledgeService
from .bb_adoptions import BbAdoption, active_library_id, pending_adoption
from .bb_models import (
    FIXED_SCOPES,
    BbBind,
    BbBinding,
    BbSetScope,
    BbThread,
    BindingScope,
    ProviderId,
    TopicSources,
)

_SCOPE = TypeAdapter(BindingScope)
_ENGINES: dict[ProviderId, EngineId] = {
    "codex": "codex",
    "acp-hermes-agent": "hermes",
    "acp-opencode": "opencode",
}
_SELECT = """
WITH RECURSIVE leaves(ancestor, leaf) AS (
    SELECT parent_chat_id, chat_id FROM bb_chat_continuations
    WHERE chat_id NOT IN (SELECT parent_chat_id FROM bb_chat_continuations)
    UNION ALL
    SELECT k.parent_chat_id, a.leaf FROM bb_chat_continuations k JOIN leaves a ON a.ancestor = k.chat_id
)
SELECT b.*, c.title, c.title_auto, c.model, c.effort, c.recording_material_id, k.parent_chat_id,
       k.expected_parent_scope_revision, k.continuation_version, k.include_history, l.leaf
FROM bb_chat_bindings b JOIN chat_threads c ON c.id = b.chat_id
LEFT JOIN bb_chat_continuations k ON k.chat_id = b.chat_id
LEFT JOIN leaves l ON l.ancestor = b.chat_id
"""


class BbBindingConflict(Exception):
    """A divergent tuple, stale revision or unavailable authority."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class ResolvedBinding:
    binding: BbBinding
    sources: SourceScope | None
    grant_revision: str


def _thread(row: sqlite3.Row) -> BbThread:
    return BbThread(chat_id=row["chat_id"], thread_id=row["thread_id"], project_id=row["project_id"],
                    host_id=row["host_id"], provider_id=row["provider_id"])


def _same_thread(row: sqlite3.Row, thread: BbThread) -> None:
    expected = _thread(row)
    if any(getattr(thread, field) != getattr(expected, field) for field in BbThread.model_fields):
        raise BbBindingConflict("BB_BINDING_MISMATCH")


def _revision(row: sqlite3.Row, rules: ChatRules, sources: SourceScope | None) -> str:
    data = (
        row["library_id"], row["scope_generation"], rules.library_sources, rules.sources_since,
        sorted(sources.only) if sources is not None and sources.only is not None else None,
        sorted(sources.excluded) if sources is not None else None,
        sorted(sources.folders) if sources is not None and sources.folders is not None else None,
    )
    return hashlib.sha256(json.dumps(data, separators=(",", ":")).encode("utf-8")).hexdigest()


class BbChatBindings:
    def __init__(self, kb: KnowledgeService) -> None:
        self.kb = kb
        self.rules = SearchRulesStore(kb.db, kb.settings)

    def _library(self) -> str:
        return active_library_id(self.kb)

    def finding_owner(self, chat_id: str) -> str:
        """Provider continuations share one immutable finding. A regular fork is a new conversation."""
        with self.kb.db.read() as connection:
            row = connection.execute(
                "WITH RECURSIVE chain(id) AS (SELECT ? UNION SELECT k.parent_chat_id "
                "FROM bb_chat_continuations k JOIN chain c ON k.chat_id = c.id) "
                "SELECT id FROM chain WHERE id NOT IN (SELECT chat_id FROM bb_chat_continuations)",
                (chat_id,),
            ).fetchone()
        if row is None:
            raise BbBindingConflict("BB_BINDING_MISMATCH")
        return str(row[0])

    def topic_of(self, scope: TopicSources) -> str:
        """The topic of a conversation, also after it was merged into another one."""
        with self.kb.db.read() as connection:
            found = live_topic(connection, scope.topic_id)
        if found is None:
            raise BbBindingConflict("BB_SCOPE_REFERENCE_MISSING")
        return found

    def _source_ids(self, scope: BindingScope, chat_id: str) -> tuple[frozenset[str], frozenset[str]] | None:
        if scope.kind == "all" or scope.kind == "explore":
            return None
        if scope.kind == "topic":
            self.topic_of(scope)
            return None
        if scope.kind == "session" or scope.kind == "material":
            material = self.kb.material_repo.get(scope.material_id)
            if material is None or (scope.kind == "session" and material.kind != "recording"):
                raise BbBindingConflict("BB_SCOPE_REFERENCE_MISSING")
            return frozenset({material.id}), frozenset({material.folder_id})
        if scope.kind == "finding":
            state = discuss_state(self.kb.db, self.finding_owner(chat_id))
            if state is None or state.finding.id != scope.finding_id:
                raise BbBindingConflict("BB_SCOPE_REFERENCE_MISSING")
            material = self.kb.material_repo.get(state.material_id) if state.material_id is not None else None
            if material is None:
                return frozenset(), frozenset()
            return frozenset({material.id}), frozenset({material.folder_id})
        if self.kb.folder_repo.get(scope.folder_id) is None:
            raise BbBindingConflict("BB_SCOPE_REFERENCE_MISSING")
        ids = frozenset([
            *(item.id for item in self.kb.materials(folder_id=scope.folder_id)),
            *(page.id for page in self.kb.page_repo.list_all(folder_id=scope.folder_id)),
        ])
        return ids, frozenset({scope.folder_id})

    def sources(self, scope: BindingScope, chat_id: str, rules: ChatRules) -> SourceScope | None:
        base = scope_of(rules)
        selected = self._source_ids(scope, chat_id)
        if selected is None:
            return base
        ids, folders = selected
        if base is not None and base.folders is not None:
            folders &= base.folders
        if base is not None and base.only is not None:
            ids &= base.only
        return SourceScope(ids, base.excluded if base is not None else frozenset(), folders)

    def _resolve(self, row: sqlite3.Row, *, require_access: bool,
                 allow_archived: bool = False) -> ResolvedBinding:
        scope = _SCOPE.validate_json(row["scope"])
        rules = self.rules.chat(row["chat_id"])
        sources = scope_of(rules)
        if require_access:
            if row["archived_at_ms"] is not None and not allow_archived:
                raise BbBindingConflict("BB_BINDING_ARCHIVED")
            if row["library_id"] != self._library():
                raise BbBindingConflict("BB_LIBRARY_MISMATCH")
            sources = self.sources(scope, row["chat_id"], rules)
        revision = _revision(row, rules, scope_of(rules))
        recording_id = row["recording_material_id"]
        if (scope.kind != "session" and scope.kind != "material") or recording_id != scope.material_id:
            recording_id = None
        view = BbBinding(**_thread(row).model_dump(), library_id=row["library_id"], scope=scope,
                         scope_revision=revision, archived_at_ms=row["archived_at_ms"],
                         title=row["title"], title_auto=bool(row["title_auto"]),
                         model=row["model"], effort=row["effort"],
                         continuation_leaf_id=row["leaf"],
                         continuation=row["parent_chat_id"] is not None, parent_chat_id=row["parent_chat_id"],
                         expected_parent_scope_revision=row["expected_parent_scope_revision"],
                         continuation_version=row["continuation_version"],
                         include_history=bool(row["include_history"]),
                         discuss_finding=discuss_badge(self.kb.db, self.finding_owner(row["chat_id"]))
                         if scope.kind == "finding" else None, recording_material_id=recording_id)
        return ResolvedBinding(view, sources, _revision(row, rules, sources))

    @staticmethod
    def row(connection: sqlite3.Connection, chat_id: str) -> sqlite3.Row:
        row = connection.execute(_SELECT + " WHERE b.chat_id = ?", (chat_id,)).fetchone()
        if row is None:
            raise NotFound("BB chat binding was not found.")
        return cast(sqlite3.Row, row)

    def matching_row(self, connection: sqlite3.Connection, thread: BbThread) -> sqlite3.Row:
        row = self.row(connection, thread.chat_id)
        _same_thread(row, thread)
        return row

    def resolve(self, connection: sqlite3.Connection, thread: BbThread, *,
                allow_archived: bool = False) -> ResolvedBinding:
        return self._resolve(self.matching_row(connection, thread), require_access=True,
                             allow_archived=allow_archived)

    def resolve_chat(self, chat_id: str) -> ResolvedBinding:
        with self.kb.db.read() as connection:
            return self._resolve(self.row(connection, chat_id), require_access=True)

    def read(self, chat_id: str) -> BbBinding:
        with self.kb.db.read() as connection:
            return self._resolve(self.row(connection, chat_id), require_access=False).binding

    def list(self, *, include_archived: bool) -> list[BbBinding]:
        with self.kb.db.read() as connection:
            where = "" if include_archived else " WHERE b.archived_at_ms IS NULL"
            rows = connection.execute(_SELECT + where + " ORDER BY c.updated_at DESC, b.chat_id").fetchall()
            return [self._resolve(row, require_access=False).binding for row in rows]

    def adoption(self, chat_id: str) -> BbAdoption:
        library_id = self._library()
        with self.kb.db.read() as connection:
            adoption = pending_adoption(connection, chat_id, library_id)
            if adoption is None:
                raise NotFound("BB chat adoption was not found.")
            self._source_ids(adoption.scope, chat_id)
            return adoption

    def bind(self, request: BbBind) -> tuple[BbBinding, bool]:
        library_id = self._library()
        if request.search_rules is not None and request.search_rules.as_global:
            raise BbBindingConflict("BB_GLOBAL_SEARCH_RULES")
        if request.continuation and not request.parent_chat_id:
            raise BbBindingConflict("BB_BINDING_MISMATCH")
        if (request.include_history or request.continuation_version) and not request.continuation:
            raise BbBindingConflict("BB_BINDING_MISMATCH")
        if (request.parent_chat_id is None) != (request.expected_parent_scope_revision is None):
            raise BbBindingConflict("BB_BINDING_MISMATCH")
        with self.kb.db.write() as connection:
            if request.expected_library_id not in (None, library_id) or library_id != self._library():
                raise BbBindingConflict("BB_LIBRARY_MISMATCH")
            present = connection.execute(_SELECT + " WHERE b.chat_id = ?", (request.chat_id,)).fetchone()
            if present is not None:
                actual = self.resolve(connection, request).binding
                if (actual.scope != request.scope or actual.continuation != request.continuation
                        or (request.continuation and (
                            actual.parent_chat_id != request.parent_chat_id
                            or actual.expected_parent_scope_revision != request.expected_parent_scope_revision
                            or actual.include_history != request.include_history
                            or actual.continuation_version != request.continuation_version))):
                    raise BbBindingConflict("BB_BINDING_MISMATCH")
                return actual, False
            adoption = pending_adoption(connection, request.chat_id, library_id)
            inherited = None
            parent_chat_model: str | None = request.model
            parent_chat_effort: str | None = request.effort
            if request.parent_chat_id is not None:
                if adoption is not None or request.search_rules is not None:
                    raise BbBindingConflict("BB_BINDING_MISMATCH")
                parent_row = self.row(connection, request.parent_chat_id)
                parent = self._resolve(parent_row, require_access=True).binding
                if (
                    parent.project_id != request.project_id or parent.host_id != request.host_id
                    or (parent.provider_id != request.provider_id and not request.continuation)
                    or parent.scope != request.scope
                    or parent.library_id != library_id
                ):
                    raise BbBindingConflict("BB_BINDING_MISMATCH")
                if request.continuation and parent.continuation_leaf_id is not None:
                    raise BbBindingConflict("BB_CONTINUATION_EXISTS")
                if parent.scope_revision != request.expected_parent_scope_revision:
                    raise BbBindingConflict("BB_SCOPE_CHANGED")
                prior = self.rules.chat(parent.chat_id)
                inherited = replace(prior, everywhere_once=False,
                                    web_mode="off" if prior.web_mode == "off" else "ask")
                parent_row_chat = connection.execute(
                    "SELECT model, effort FROM chat_threads WHERE id = ?", (parent.chat_id,),
                ).fetchone()
                if parent_row_chat is not None and not request.continuation:
                    if parent_chat_model is None:
                        parent_chat_model = parent_row_chat["model"]
                    if request.effort is None:
                        parent_chat_effort = parent_row_chat["effort"]
            if adoption is not None:
                if (request.scope != adoption.scope or (adoption.model is not None
                                                       and request.provider_id != adoption.provider_id)):
                    raise BbBindingConflict("BB_BINDING_MISMATCH")
            elif connection.execute("SELECT 1 FROM chat_threads WHERE id = ?", (request.chat_id,)).fetchone():
                raise BbBindingConflict("BB_LEGACY_CHAT")
            elif request.scope.kind in FIXED_SCOPES and not request.continuation:
                raise BbBindingConflict("BB_ADOPTION_REQUIRED")
            if connection.execute("SELECT 1 FROM bb_chat_bindings WHERE thread_id = ?",
                                  (request.thread_id,)).fetchone():
                raise BbBindingConflict("BB_THREAD_ALREADY_BOUND")
            self._source_ids(request.scope, request.parent_chat_id or request.chat_id)
            if adoption is None:
                now = utc_now()
                title = (request.title or "").strip()
                material = (self.kb.material_repo.get(request.scope.material_id)
                            if request.scope.kind == "session" or request.scope.kind == "material" else None)
                recording_id = material.id if material is not None and material.kind == "recording" else None
                if material is not None and not title:
                    title = material.title
                folders = ((material.folder_id,) if material is not None else
                           (request.scope.folder_id,) if request.scope.kind == "group" else ())
                ChatRepository.insert(
                    connection,
                    Chat(
                        id=request.chat_id, title=title or "New chat",
                        title_auto=request.title_auto or not title, pinned=False,
                        engine=_ENGINES[request.provider_id], model=parent_chat_model,
                        effort=parent_chat_effort, recording_material_id=recording_id,
                        folder_ids=folders, unread=False, last_preview="", created_at=now, updated_at=now,
                    ),
                    search_rules=(request.search_rules.initial(self.rules.global_rules())
                                  if request.search_rules is not None
                                  else inherited or self.rules.defaults()),
                )
            else:
                connection.execute(
                    "UPDATE chat_threads SET engine = ?, model = ?, effort = ? WHERE id = ?",
                    (_ENGINES[request.provider_id], request.model or adoption.model,
                     request.effort if "effort" in request.model_fields_set else adoption.effort,
                     request.chat_id),
                )
                connection.execute("DELETE FROM bb_chat_adoptions WHERE chat_id = ?", (request.chat_id,))
            connection.execute(
                "INSERT INTO bb_chat_bindings "
                "(chat_id, thread_id, project_id, host_id, provider_id, library_id, scope, scope_generation) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (request.chat_id, request.thread_id, request.project_id, request.host_id, request.provider_id,
                 library_id, _SCOPE.dump_json(request.scope).decode("utf-8"), secrets.token_hex(16)),
            )
            if request.continuation:
                connection.execute(
                    "INSERT INTO bb_chat_continuations "
                    "(chat_id, parent_chat_id, expected_parent_scope_revision, continuation_version, "
                    "include_history) VALUES (?, ?, ?, ?, ?)",
                    (request.chat_id, request.parent_chat_id, request.expected_parent_scope_revision,
                     request.continuation_version, request.include_history),
                )
                connection.execute(
                    "UPDATE bb_chat_activations SET revoked = 1 WHERE chat_id = ? AND revoked = 0",
                    (request.parent_chat_id,),
                )
            return self.resolve(connection, request).binding, True

    def set_scope(self, request: BbSetScope) -> BbBinding:
        with self.kb.db.write() as connection:
            current = self._resolve(self.matching_row(connection, request), require_access=False).binding
            if current.archived_at_ms is not None:
                raise BbBindingConflict("BB_BINDING_ARCHIVED")
            if current.library_id != self._library():
                raise BbBindingConflict("BB_LIBRARY_MISMATCH")
            if current.scope == request.scope:
                self._source_ids(request.scope, request.chat_id)
                return current
            if not FIXED_SCOPES.isdisjoint((current.scope.kind, request.scope.kind)):
                raise BbBindingConflict("BB_SCOPE_FIXED")
            if current.scope_revision != request.expected_scope_revision:
                raise BbBindingConflict("BB_SCOPE_CHANGED")
            self._source_ids(request.scope, request.chat_id)
            connection.execute(
                "UPDATE bb_chat_bindings SET scope = ?, scope_generation = ? WHERE chat_id = ?",
                (_SCOPE.dump_json(request.scope).decode("utf-8"), secrets.token_hex(16), request.chat_id),
            )
            connection.execute("UPDATE bb_chat_activations SET revoked = 1 WHERE chat_id = ? AND revoked = 0",
                               (request.chat_id,))
            return self.resolve(connection, request).binding

    @staticmethod
    def _chain(connection: sqlite3.Connection, chat_id: str) -> tuple[str, ...]:
        rows = connection.execute(
            "WITH RECURSIVE family(id) AS (SELECT ? UNION SELECT k.parent_chat_id "
            "FROM bb_chat_continuations k JOIN family f ON k.chat_id = f.id "
            "UNION SELECT k.chat_id FROM bb_chat_continuations k JOIN family f ON k.parent_chat_id = f.id) "
            "SELECT id FROM family", (chat_id,),
        )
        return tuple(str(row[0]) for row in rows)

    def archive(self, thread: BbThread, now_ms: int) -> BbBinding:
        with self.kb.db.write() as connection:
            self.matching_row(connection, thread)
            ids = json.dumps(self._chain(connection, thread.chat_id))
            connection.execute("UPDATE bb_chat_bindings SET archived_at_ms = COALESCE(archived_at_ms, ?) "
                               "WHERE chat_id IN (SELECT value FROM json_each(?))", (now_ms, ids))
            connection.execute("UPDATE bb_chat_activations SET revoked = 1 WHERE revoked = 0 "
                               "AND chat_id IN (SELECT value FROM json_each(?))", (ids,))
            return self._resolve(self.row(connection, thread.chat_id), require_access=False).binding

    def restore(self, thread: BbThread) -> BbBinding:
        with self.kb.db.write() as connection:
            self.matching_row(connection, thread)
            ids = json.dumps(self._chain(connection, thread.chat_id))
            if connection.execute("SELECT 1 FROM bb_chat_deletions "
                                  "WHERE chat_id IN (SELECT value FROM json_each(?))", (ids,)).fetchone():
                raise BbBindingConflict("BB_DELETE_PENDING")
            connection.execute("UPDATE bb_chat_bindings SET archived_at_ms = NULL "
                               "WHERE chat_id IN (SELECT value FROM json_each(?))", (ids,))
            return self.resolve(connection, thread).binding

    def sync_chat(
        self, chat_id: str, *, title: str | None = None,
        provider_id: ProviderId | None = None,
        configure: bool = False, model: str | None = None, effort: str | None = None,
    ) -> None:
        library_id = self._library()
        with self.kb.db.write() as connection:
            allowed = connection.execute(
                "SELECT 1 FROM bb_chat_bindings WHERE chat_id = ? AND library_id = ? "
                "UNION ALL "
                "SELECT 1 FROM bb_chat_adoptions WHERE chat_id = ? AND library_id = ? LIMIT 1",
                (chat_id, library_id, chat_id, library_id),
            ).fetchone()
            if allowed is None:
                raise NotFound("BB chat was not found.")
            if provider_id is not None:
                row = connection.execute(
                    "SELECT provider_id FROM bb_chat_bindings WHERE chat_id = ?", (chat_id,),
                ).fetchone()
                if row is not None and row["provider_id"] != provider_id:
                    raise BbBindingConflict("BB_BINDING_MISMATCH")
                if row is None and configure:
                    connection.execute("UPDATE chat_threads SET engine = ? WHERE id = ?",
                                       (_ENGINES[provider_id], chat_id))
            if title is not None:
                clean = title.strip()[:200]
                if clean:
                    connection.execute(
                        "UPDATE chat_threads SET title = ?, title_auto = 0 WHERE id = ?",
                        (clean, chat_id),
                    )
            if configure:
                connection.execute(
                    "UPDATE chat_threads SET model = ?, effort = ? WHERE id = ?",
                    (model, effort, chat_id),
                )
