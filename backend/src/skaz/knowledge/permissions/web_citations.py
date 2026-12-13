"""Read receipts for web citations. Only passages used in answers are kept on disk."""
from __future__ import annotations

import threading
from collections import OrderedDict
from dataclasses import replace
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit
from weakref import WeakKeyDictionary

from ..agents.tools import ToolInputError
from ..agents.web import WebLink
from ..chats.model import WebCitePart
from ..sources.fetch import LinkRejected, literal_address, public_name
from ..store.database import KnowledgeDatabase
from .search_rules import ActiveRules, SearchRulesStore, active_rules, screen
from .web_search import WebSearchRecord, WebSearchStore

if TYPE_CHECKING:
    from ..service import KnowledgeService

NOT_APPROVED = "This URL is not an approved search result in this chat. Search and obtain approval first."
OUTSIDE_SITES = ("This page or redirect is outside the search's approved sites or the chat's current "
                 "site rules.")
# Keyed by the open library, not its path. The cache is shared by both chat adapters and disappears
# on close. Its values must not retain a reference to a database, reader, run, or online session.
_Pending = OrderedDict[str, tuple[str, str, WebCitePart]]
_pending: WeakKeyDictionary[KnowledgeDatabase, _Pending] = WeakKeyDictionary()
_lock = threading.Lock()
_MAX_PENDING = 4_800  # up to 200 full read windows with 24 references each


def guard_read(store: WebSearchStore, rules: SearchRulesStore, chat_id: str, search_id: str,
               original: str, destination: str) -> None:
    latest = store.get(search_id)
    if (latest is None or latest.chat_id != chat_id or latest.status != "allowed"
            or latest.execution not in (None, "done", "unknown")
            or not any(link.url == original for link in latest.links)):
        raise ToolInputError(NOT_APPROVED)
    orig_parts = urlsplit(original)
    dest_parts = urlsplit(destination)
    dest_host = (dest_parts.hostname or "").lower().rstrip(".")
    try:
        dest_literal = literal_address(dest_host) if dest_host else None
    except LinkRejected as error:
        raise ToolInputError(OUTSIDE_SITES) from error
    if (dest_parts.scheme not in ("http", "https")
            or (orig_parts.scheme == "https" and dest_parts.scheme != "https")
            or dest_literal is not None
            or not public_name(destination)):
        raise ToolInputError(OUTSIDE_SITES)
    # An unspent exception is not a general bypass. Only this search's spent exception lifts Only.
    current = active_rules(rules.global_rules(), replace(rules.chat(chat_id), everywhere_once=False),
                           beta=rules.beta())
    if latest.rules is not None and latest.rules.everywhere_once:
        current = replace(current, only=())
    requested = ActiveRules(only=latest.allowed_domains, never=latest.blocked_domains)
    links = (WebLink("", original), WebLink("", destination))
    if any(len(screen(links, rule).kept) != len(links) for rule in (latest.rules, current, requested)):
        raise ToolInputError(OUTSIDE_SITES)


def remember_passages(store: WebSearchStore, record: WebSearchRecord, result: dict[str, Any]) -> None:
    """Called after the last access guard, exclusively by the actual readers."""
    if not isinstance(store, WebSearchStore):  # a standalone benchmark without chat storage
        return
    with _lock:
        pending = _pending.setdefault(store.db, OrderedDict())
        for ref in result["passages"]:
            key = ref["cite"].removeprefix("⟦w:").removesuffix("⟧")
            text = result["text"][ref["start"]:ref["end"]]
            part = WebCitePart(key, result["title"], result["final_url"], text, result["fetched_at"])
            pending[key] = record.id, result["url"], part
        while len(pending) > _MAX_PENDING:
            pending.popitem(last=False)


def resolve_passage(kb: KnowledgeService, chat_id: str, key: str) -> WebCitePart | None:
    """Never fetch a page during projection. Replay a previously verified answer verbatim."""
    with kb.db.read() as connection:
        row = connection.execute(
            "SELECT c.* FROM web_citations c JOIN web_search_requests s ON s.id=c.search_id "
            "WHERE c.id=? AND s.chat_id=?", (key, chat_id)).fetchone()
    if row:
        return WebCitePart(key, row["title"], row["url"], row["excerpt"], row["fetched_at"])
    with _lock:
        pending = _pending.get(kb.db)
        candidate = pending.get(key) if pending else None
    if candidate is None:
        return None
    search_id, original, part = candidate
    with kb.db.write() as connection:
        try:
            guard_read(WebSearchStore(kb.db), SearchRulesStore(kb.db, kb.settings), chat_id,
                       search_id, original, part.url)
        except ToolInputError:
            return None
        connection.execute(
            "INSERT OR IGNORE INTO web_citations (id,search_id,title,url,excerpt,fetched_at) "
            "VALUES (?,?,?,?,?,?)", (key, search_id, part.title, part.url, part.text, part.fetched_at))
    return part
