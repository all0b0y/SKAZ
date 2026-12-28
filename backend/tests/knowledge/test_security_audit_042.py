"""Regression tests for 0.4.2 security audit findings (H1-1..H3-3)."""
from __future__ import annotations

import ipaddress
import time

import pytest

from skaz.knowledge.agents.tools import (
    SOURCE_FILTER,
    ListFoldersArgs,
    ToolInputError,
    _folder,
    _list_folders,
    _search_cursor,
    _search_offsets,
)
from skaz.knowledge.agents.web import WebLink
from skaz.knowledge.chats.model import Chat
from skaz.knowledge.chats.store import ChatRepository
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.permissions.search_rules import SearchRulesStore
from skaz.knowledge.permissions.web_citations import OUTSIDE_SITES, guard_read
from skaz.knowledge.permissions.web_passages import passage_refs
from skaz.knowledge.permissions.web_search import WebSearchRecord, WebSearchStore
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources.fetch import public_address


class _OnlyAllowed:
    excluded: frozenset[str] = frozenset()

    def __init__(self, allowed: set[str]) -> None:
        self.allowed = allowed
        self.only = frozenset(allowed)

    def allows(self, item_id: str) -> bool:
        return item_id in self.allowed


# -- H2-2: SSRF address policy hardening ---------------------------------------------------------


@pytest.mark.parametrize("raw", [
    "64:ff9b::127.0.0.1",
    "64:ff9b::10.0.0.1",
    "64:ff9b:1::127.0.0.1",
    "::ffff:0:127.0.0.1",
    "fec0::1",
    "224.0.0.1",
    "239.255.255.250",
    "ff02::1",
    "::ffff:127.0.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "198.18.0.1",
    "0.0.0.0",
    "::",
])
def test_public_address_rejects_nat64_siit_sitelocal_and_multicast(raw: str) -> None:
    assert not public_address(ipaddress.ip_address(raw))


@pytest.mark.parametrize("raw", [
    "93.184.216.34",
    "1.1.1.1",
    "2606:2800:220:1:248:1893:25c8:1946",
])
def test_public_address_accepts_global_unicast(raw: str) -> None:
    assert public_address(ipaddress.ip_address(raw))


# -- H2-6: No polynomial backtracking in passage_refs -------------------------------------------


def test_passage_refs_does_not_backtrack_on_punctuation_runs() -> None:
    adversarial = "." * 3599 + "a"
    started = time.perf_counter()
    refs = passage_refs(adversarial)
    elapsed = time.perf_counter() - started
    assert refs == []
    assert elapsed < 0.25


# -- H3-2: Keyed HMAC search cursor and bounded offsets -----------------------------------------


def test_search_cursor_rejects_forged_tokens_and_oversized_offsets() -> None:
    key = '[{"query":"quantum"},null,null,[]]'
    offsets = {"materials": 1, "fragments": 2, "pages": 3, "blocks": 4}
    token = _search_cursor(key, offsets)
    assert _search_offsets(key, token) == offsets
    with pytest.raises(ToolInputError):
        _search_offsets(key, "1,2,3,4.0000000000000000")
    # Tampering with offsets invalidates the HMAC tag
    _, tag = token.rsplit(".", 1)
    with pytest.raises(ToolInputError):
        _search_offsets(key, f"99.2.3.4.{tag}")
    # Offsets above _MAX_SEARCH_OFFSET (10_000) are rejected even if signed
    huge = _search_cursor(key, {"materials": 10_001, "fragments": 0, "pages": 0, "blocks": 0})
    with pytest.raises(ToolInputError):
        _search_offsets(key, huge)


# -- H3-1: Folder listing and lookup obey SOURCE_FILTER -----------------------------------------


def test_list_folders_and_folder_lookup_respect_source_filter(ready: KnowledgeService) -> None:
    allowed_folder = ready.create_folder("AllowedFolder")
    secret_folder = ready.create_folder("SecretFolder")
    allowed_mat = ready.create_material(
        allowed_folder.id, "Allowed Note", "text", [FragmentInput(text="Visible note.")],
    )
    ready.create_material(
        secret_folder.id, "Hidden Note", "text", [FragmentInput(text="Hidden note.")],
    )

    token = SOURCE_FILTER.set(_OnlyAllowed({allowed_mat.manifest.id}))
    try:
        listed = _list_folders(ready, ListFoldersArgs())
        names = [f["name"] for f in listed["folders"]]
        assert names == ["AllowedFolder"]
        assert listed["folders"][0]["materials"] == 1
        found = _folder(ready, "AllowedFolder")
        assert found is not None and found.id == allowed_folder.id
        with pytest.raises(ToolInputError, match="not found"):
            _folder(ready, "SecretFolder")
    finally:
        SOURCE_FILTER.reset(token)


# -- H2-4: guard_read rejects IP-literal redirects, HTTPS downgrades, and non-default ports -----


@pytest.mark.parametrize("destination", [
    "https://93.184.216.34/target",
    "https://[2606:2800:220:1:248:1893:25c8:1946]/target",
    "http://papers.example.org/downgraded",
    "https://papers.example.org:8443/alt-port",
])
def test_guard_read_blocks_ip_literals_downgrades_and_non_default_ports(
        ready: KnowledgeService, destination: str) -> None:
    chat = Chat(
        "chat-1", "Security check", False, False, "codex", None, None, None, (), False, "",
        "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z",
    )
    ChatRepository(ready.db).create(chat)
    store = WebSearchStore(ready.db)
    rules = SearchRulesStore(ready.db, ready.settings)
    original = "https://papers.example.org/article"
    record = WebSearchRecord(
        id="web-1", chat_id=chat.id, message_id="msg-1", run_id="run-1", engine="codex",
        query="topic", allowed_domains=(), blocked_domains=(), status="allowed", auto=False,
        reason=None, links=(WebLink("Article", original),), created_at="2026-01-01T00:00:00Z",
        decided_at="2026-01-01T00:00:00Z", execution="done",
    )
    store.add(record)
    store.update("web-1", expect=("allowed",), links=(WebLink("Article", original),), execution="done")
    guard_read(store, rules, chat.id, "web-1", original, "https://papers.example.org/final")
    with pytest.raises(ToolInputError, match=OUTSIDE_SITES[:20]):
        guard_read(store, rules, chat.id, "web-1", original, destination)
