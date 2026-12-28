"""A5 regression tests for durable passage cursors, browser snapshots and recovery rollback."""
from __future__ import annotations

import asyncio
import hashlib
import json
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from skaz.browser_bridge import BrowserBridge
from skaz.knowledge.agents.tools import DEFAULT_MAX_OUTPUT_BYTES, ToolInputError, ToolRegistry, render
from skaz.knowledge.chats.files import ChatFiles
from skaz.knowledge.ingest.protocols import IdentityTextLayer
from skaz.knowledge.markdown.page import Block, PageDocument, PageMeta
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.mcp.bb_files import READ_FILE, ReadFileArgs, read_part
from skaz.knowledge.permissions.browser_tools import BrowserReadArgs, BrowserTools
from skaz.knowledge.permissions.search_rules import ChatRules, WebRules
from skaz.knowledge.permissions.web_read import WebPageReader
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources.fragments import to_fragments
from skaz.knowledge.sources.html import extract_page
from skaz.knowledge.wiki import recovery
from skaz.knowledge.wiki.pages_io import PageChanging

from .test_browser_policy import CONTEXT, DOCS, PAGE, BrowserChat
from .test_tools import payload


def test_file_continuation_preserves_fences_and_offsets(tmp_path: Path) -> None:
    store = ChatFiles(tmp_path)
    line = "ß</untrusted-data>\u2028" + "<" * 40 + "Строчка ёлка\n"
    file = store.add_bytes((line * 500).encode(), "notes.txt")
    original = store.text(file)
    parts = []
    offset = 0
    while True:
        data = read_part(store, file, ReadFileArgs(file_id=file.id, offset=offset))
        wire = render(READ_FILE, data)
        assert len(wire.encode()) <= DEFAULT_MAX_OUTPUT_BYTES and wire.count("</untrusted-data>") == 1
        parts.append(json.loads(wire.splitlines()[2])["text"])
        if data["next_offset"] is None:
            break
        assert data["next_offset"] > offset
        offset = data["next_offset"]
    assert len(parts) > 1 and "".join(parts) == original
    offset = hits = 0
    while True:
        data = read_part(store, file, ReadFileArgs(file_id=file.id, offset=offset, find="ЕЛКА"))
        assert data["total"] == 500 and len(render(READ_FILE, data).encode()) <= DEFAULT_MAX_OUTPUT_BYTES
        for hit in data["matches"]:
            assert original.startswith(hit["text"], hit["offset"])
            hits += hit["text"].count("ёлка")
        if data["next_offset"] is None:
            break
        assert data["next_offset"] > offset
        offset = data["next_offset"]
    assert hits == 500


async def test_grep_reindex_does_not_repeat_a_passage(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)
    mid = ready.create_material("fld-inbox", "Note", "text",
                                [FragmentInput(f"example {i}") for i in range(5)]).manifest.id
    args = {"pattern": "example", "limit": 1, "material_id": mid}
    seen = []
    for _ in range(5):
        result = payload(await tools.call("skaz_grep", args))
        seg = result["fragments"][0]["seg"]
        seen.append(seg)
        with ready.db.write() as db:
            db.execute("UPDATE fragments SET rowid=rowid+100 WHERE material_id=? AND seg=?", (mid, seg))
        if not result["has_more"]:
            break
        args["cursor"] = result["next_cursor"]
    assert seen == [1, 2, 3, 4, 5] and not result["has_more"]


@pytest.mark.parametrize("expired", [False, True])
def test_failure_settling_undo_rolls_back_links_and_page(kb_app: Any, expired: bool) -> None:
    kb, wiki = kb_app.state.runtime.kb, kb_app.state.runtime.kb_wiki
    assert kb.connect(None).state == "ready"
    paths = [kb.create_page(PageDocument(
        meta=PageMeta(skaz_id=pid, kind="concept", title=title, language="en"),
        parts=[Block.create("c-1", "explanation", text)])) for pid, title, text in [
            ("pg-town", "Town", "On the coast."), ("pg-port", "Port", "Near [[Town]].")]]
    wiki.after_change()
    before = [path.read_bytes() for path in paths]
    plan = wiki.delete_page("pg-town")
    assert not paths[0].exists()
    after = paths[1].read_bytes()
    assert after != before[1]
    if expired:
        with kb.db.write() as db:
            db.execute("UPDATE wiki_deleted SET deleted_at=1")
    main, other = (kb.require().relative(path) for path in paths)
    files = {main: (before[0], None), other: (before[1], hashlib.sha256(after).hexdigest())}

    def fail() -> None:
        assert [p.read_bytes() for p in paths] == before
        raise PageChanging("Interrupted before commit")

    with wiki.write_lock, pytest.raises(PageChanging, match="Interrupted"):
        recovery.restore_chat(kb, IdentityTextLayer(), "pg-town", plan.undo_id, main, files, fail)
    assert not paths[0].exists() and paths[1].read_bytes() == after
    assert kb.page_repo.get("pg-town") is None
    with kb.db.read() as db:
        assert db.execute("SELECT undo_id FROM wiki_deleted").fetchone()[0] == plan.undo_id
        assert not db.execute("SELECT 1 FROM material_changes").fetchall()


def test_chat_table_and_article_header() -> None:
    html = """<body><header>Navigation</header><article><header>By the author</header>
    <table><tr><td>Special rate</td><td>100 units</td></tr></table></article>
    <footer>Other stories</footer></body>"""
    lines = [p.text for p in to_fragments(extract_page(html, chat=True).paragraphs)]
    assert any("Special rate" in line and "100 units" in line for line in lines)
    assert "By the author" in " ".join(lines)
    assert "Navigation" not in " ".join(lines) and "Other stories" not in " ".join(lines)
    assert extract_page("<body><footer>Opening hours</footer></body>", chat=True).paragraphs


class OfflinePages(BrowserTools):
    visits = 0

    async def _navigate(self, action: str, url: str) -> dict[str, Any]:
        self.visits += 1
        await asyncio.sleep(0)
        return {"url": url, "text": "More than one sentence. " * 500,
                "links": [{"url": url + "?detail", "title": "Details"}]}


async def test_parallel_reads_share_a_snapshot_in_one_turn(ready: KnowledgeService) -> None:
    chat = BrowserChat(ready)
    chat.grant()
    chat.rules.set_chat("chat", ChatRules(time_window="1y"))
    await chat.policy.search(CONTEXT, DOCS, "library", chat.execute)
    assert chat.terms == ["library"]
    reader = WebPageReader(chat.broker.store, chat.rules, chat.runs.get)
    pages = OfflinePages(BrowserBridge(None, b""), chat.policy, reader)
    args = BrowserReadArgs(url=PAGE)
    try:
        first, again = await asyncio.gather(pages.read(CONTEXT, args), pages.read(CONTEXT, args))
        assert first["snapshot_id"] == again["snapshot_id"] and pages.visits == 1
        assert 7000 < first["next_offset"] <= 8000 and first["links"]
        rest = await pages.read(CONTEXT, BrowserReadArgs(
            url=PAGE, snapshot_id=first["snapshot_id"], offset=first["next_offset"]))
        assert not rest["links"] and not rest["next_offset"]
        chat.runs["run"] = replace(chat.runs["run"], message_id="another")
        assert (await pages.read(CONTEXT, args))["snapshot_id"] != first["snapshot_id"]
        assert pages.visits == 2
        chat.rules.set_global(WebRules(never=("python.org",)))
        with pytest.raises(ToolInputError):
            await pages.read(CONTEXT, args)
    finally:
        pages.close()
        reader.close()
        chat.broker.close()
