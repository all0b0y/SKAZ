# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Bounded performance probes on an indexed catalog and the in-process BB API."""
from __future__ import annotations

import json
import re
from collections import Counter
from pathlib import Path
from time import perf_counter

import httpx

from skaz.knowledge.agents.tools import SearchArgs, ToolRegistry
from skaz.knowledge.index import indexer
from skaz.knowledge.library.library import Library
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.mcp.bb_models import AllSources, BbBind
from skaz.knowledge.mcp.bb_runtime import BbChatMcp
from tests.conftest import TOKEN
from tests.knowledge.test_index_scale import synthetic_scan
from tests.knowledge.test_tools import payload

from .test_library_guard import activate, thread

HERE = Path(__file__).resolve().parent


BASE = "/kb/internal/bb"


def sql_counts(statements):
    return Counter(
        re.match(r"\s*([A-Z]+)", statement.upper())[1]
        for statement in statements if re.match(r"\s*[A-Z]+", statement.upper())
    )


async def test_preview_send_and_release_of_same_attachment(kb_app, monkeypatch):
    runtime = kb_app.state.runtime
    kb = runtime.kb
    assert kb.connect(None).state == "ready"
    rows = 6000
    text = "Port log entries are stable. " * 16
    original = kb.create_material(kb.folders()[0].id, "Log book", "text",
                                  [FragmentInput(text=f"Entry {n}: {text}") for n in range(rows)])
    mid = original.manifest.id
    size = original.source_path.stat().st_size
    read_file = Library.read_material
    file_loads = []

    def measure_file(self, material_id, **kwargs):
        result = read_file(self, material_id, **kwargs)
        if material_id == mid:
            file_loads.append(len(result.fragments))
        return result

    monkeypatch.setattr(Library, "read_material", measure_file)
    chat = thread(suffix="preview")
    runtime.kb_bb_mcp.bindings.bind(BbBind(**chat.model_dump(), scope=AllSources(kind="all")))
    headers = {"Authorization": f"Bearer {TOKEN}"}
    variants = [{"text": f"Give a short summary of the log{suffix}.", "attachments": [mid]} for suffix in ("", " book", " book again")]
    audit = []
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=kb_app), base_url="http://127.0.0.1") as http:
        async def request(path, data):
            file_loads.clear()
            with kb.db.read() as db:
                stmts = []
                db.set_trace_callback(stmts.append)
            start = perf_counter()
            try:
                result = await http.post(BASE + path, json=data, headers=headers)
            finally:
                with kb.db.read() as db:
                    db.set_trace_callback(None)
            elapsed = (perf_counter() - start) * 1000
            assert result.is_success, (path, result.text)
            hashed_reads = [s for s in stmts if s.startswith("SELECT material_id,seg,page,start_ms,end_ms,speaker,text FROM fragments")]
            audit.append({"path": path, "ms_with_trace": round(elapsed, 2), "sql": sql_counts(stmts),
                          "hash_full_text_reads": len(hashed_reads), "file_loads": file_loads.copy(),
                          "http_response_bytes": len(result.content)})
            return result.json() if result.content else {}

        revisions = []
        for draft in variants:
            preview = await request("/preview", {"chat_id": chat.chat_id, "input": draft})
            revisions.append(preview["revision"])
        assert len(set(revisions)) == 1
        compose = await request("/compose", {**chat.model_dump(), "request_id": "send-log", "defer_profile": True,
                                "input": {**variants[-1], "sources_revision": revisions[-1]}})
        await request("/check-dispatch", {**chat.model_dump(), "request_id": "send-log", "release_profile": True})
        await request("/check-dispatch", {**chat.model_dump(), "request_id": "send-log"})
        output = {"fragments": rows, "text_chars": sum(len(f.text) for f in original.fragments),
                  "source_file_bytes": size, "same_revision": True,
                  "prepared_chars": len(compose["text"]), "calls": audit}
        (HERE / "preview_scale.json").write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n")
        file_load_count = sum(len(step["file_loads"]) for step in audit)
        repeated_compose = [step["hash_full_text_reads"] for step in audit if step["path"] == "/compose"]
        assert file_load_count <= 1 and len(repeated_compose) == 1 and repeated_compose[0] <= 1, (
            f"same_revision={output['same_revision']}; full_file_loads={file_load_count}; hash_reads_in_compose={repeated_compose}"
        )


async def test_listing_wiki_summaries_does_not_read_each_full_page(ready, monkeypatch):
    indexer.replace_index(ready.db, synthetic_scan(1, 1, 8, blocks=10))
    opened = []
    current = ready.page_repo.blocks

    def measure(page_id):
        blocks = current(page_id)
        opened.append(len(blocks))
        return blocks

    monkeypatch.setattr(ready.page_repo, "blocks", measure)
    found = payload(await ToolRegistry(ready).call("skaz_wiki_index", {"limit": 8}))
    assert len(found["pages"]) == 8 and all(p["summary"] for p in found["pages"])
    assert sum(opened) <= len(found["pages"]), f"pages=8 full_block_loads={opened} total_blocks={sum(opened)}"


async def test_recent_speech_fetches_only_the_requested_window(ready, monkeypatch):
    indexer.replace_index(ready.db, synthetic_scan(1, 180, 0))
    old_rows = []
    original = ready.material_repo.fragments

    def observed(mid):
        rows = original(mid)
        old_rows.extend(f.seg for f in rows if f.seg <= 120)
        return rows

    monkeypatch.setattr(ready.material_repo, "fragments", observed)
    found = payload(await ToolRegistry(ready).call("skaz_recent_speech", {"material_id": "mat-0", "minutes": 1}))
    assert found["fragments"] and found["fragments"][0]["seg"] == 121
    assert not old_rows, f"returned={len(found['fragments'])} older_rows_loaded={len(old_rows)}"


def test_search_guard_resolves_active_turn_scope_once_under_the_same_lock(ready, monkeypatch):
    bb = BbChatMcp(ready, port=8765)
    current = thread(suffix="guard-trace")
    bb.bindings.bind(BbBind(**current.model_dump(), scope=AllSources(kind="all")))
    ctx = activate(bb, current, "this-turn", "Where is the bridge beacon?")
    original = bb._active
    resolutions = []

    def observe(activation_id, **kwargs):
        resolutions.append(activation_id)
        return original(activation_id, **kwargs)

    monkeypatch.setattr(bb, "_active", observe)
    refused = bb._check_search(ctx.run_id, "skaz_search", SearchArgs(query="bridge beacon"))
    assert refused is None
    assert len(resolutions) <= 1, f"same_activation={len(set(resolutions)) == 1}; repeated_scope_resolutions={len(resolutions)}"
