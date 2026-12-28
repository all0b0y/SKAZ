"""Bounded, in-memory dependencies for checking completed answers without their text."""
from __future__ import annotations

import hashlib
import secrets
import sqlite3
from collections import OrderedDict
from dataclasses import dataclass
from typing import TYPE_CHECKING

from ..chats.blocks import ChatWebResults
from ..service import KnowledgeService

if TYPE_CHECKING:
    from ..store.records import PageRecord
    from .bb_bindings import ResolvedBinding
    from .bb_projection import AnswerReferences


@dataclass(frozen=True)
class _Entry:
    scope: tuple[str, ...]
    ids: tuple[str, ...]
    refs: AnswerReferences
    version: bytes
    size: int


class AnswerStamps:
    """Owned by the binding store. All access is under its library's database lock."""

    def __init__(self) -> None:
        self._entries: OrderedDict[str, _Entry] = OrderedDict()
        self._size = 0

    def remember(self, entry: _Entry, stamp: str) -> None:
        self._entries[stamp] = entry
        self._size += entry.size
        while len(self._entries) > 4096 or self._size > 4_000_000:
            self._size -= self._entries.popitem(last=False)[1].size

    def lookup(self, stamp: str) -> _Entry | None:
        entry = self._entries.get(stamp)
        if entry:
            self._entries.move_to_end(stamp)
        return entry


class AnswerVersions:
    """One request. Share database lookups across answers citing the same source."""

    def __init__(self, kb: KnowledgeService, db: sqlite3.Connection, resolved: ResolvedBinding,
                 stamps: AnswerStamps) -> None:
        self.kb = kb
        self.db = db
        self.sources = resolved.sources
        self.binding = b = resolved.binding
        self.scope = (b.library_id, b.chat_id, b.thread_id, b.project_id, b.host_id, b.provider_id,
                      b.scope_revision, resolved.grant_revision, str(b.archived_at_ms))
        self.stamps = stamps
        self.links = ChatWebResults(kb, b.chat_id)
        self._versions: dict[tuple[object, ...], bytes] = {}

    def _rows(self, query: str, *args: object) -> bytes:
        key = (query, *args)
        if key not in self._versions:
            digest = hashlib.sha256()
            for row in self.db.execute(query, args):
                digest.update(repr(tuple(row)).encode())
            self._versions[key] = digest.digest()
        return self._versions[key]

    def _version(self, refs: AnswerReferences, saved: PageRecord | None) -> bytes:
        digest = hashlib.sha256()
        for material, seg in refs.materials:
            if self.sources is not None and not self.sources.allows(material):
                # The answer only tells an existing hidden source from a missing one.
                digest.update(self._rows("SELECT 1 FROM materials WHERE id=?", material))
                continue
            digest.update(self._rows(
                "SELECT m.*, a.stamp, a.source_revision, f.name, pub.year, d.deleted_at "
                "FROM (SELECT ? AS id) r LEFT JOIN materials m ON m.id=r.id "
                "LEFT JOIN material_access a ON a.id=m.id LEFT JOIN folders f ON f.id=m.folder_id "
                "LEFT JOIN material_publications pub ON pub.material_id=m.id "
                "LEFT JOIN citation_removals d ON d.library_id=? AND d.material_id=r.id",
                material, self.binding.library_id))
            digest.update(self._rows("SELECT * FROM fragments WHERE material_id=? AND seg=?", material, seg))
            digest.update(self._rows("SELECT * FROM corrections WHERE material_id=? AND seg=? ORDER BY id",
                                     material, seg))
        for page, block in refs.pages:
            if self.sources is not None and not self.sources.allows(page):
                continue
            digest.update(self._rows("SELECT title,kind,file_sha256 FROM pages WHERE id=?", page))
            if block:
                digest.update(self._rows("SELECT hash FROM blocks WHERE page_id=? AND block_id=?",
                                         page, block))
        for citation in refs.web:
            digest.update(self._rows(
                "SELECT c.*, s.status, s.links FROM web_citations c JOIN web_search_requests s "
                "ON s.id=c.search_id WHERE c.id=? AND s.chat_id=?", citation, self.binding.chat_id))
        for url in refs.urls:
            digest.update(repr(self.links.get(url)).encode())
        if saved:
            digest.update(repr((saved.id, saved.title, saved.file_sha256)).encode())
        return digest.digest()

    def current(self, message_id: str, stamp: str) -> bool:
        from .bb_chat_actions import saved_answer_page

        entry = self.stamps.lookup(stamp)
        if entry is None or entry.scope != self.scope or entry.ids[0] != message_id:
            return False
        saved = saved_answer_page(self.kb, self.binding, entry.ids)
        return entry.version == self._version(entry.refs, saved)

    def issue(self, ids: tuple[str, ...], refs: AnswerReferences,
              saved: PageRecord | None, unchanged: bool) -> str:
        stamp = secrets.token_urlsafe(24)
        # A concurrent edit during projection must not certify old parts against new data.
        if unchanged:
            size = len(repr((self.scope, ids, refs)))
            if size <= 4_000_000:
                self.stamps.remember(_Entry(self.scope, ids, refs, self._version(refs, saved), size), stamp)
        return stamp
