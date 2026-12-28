# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Lifecycle checks on disposable, local SKAZ application fixtures."""
from collections import Counter
from time import perf_counter
from typing import Any

import httpx
import pytest

from tests.knowledge.test_bb_chat_mcp import CONTROL, MAIN, _binding, _control, _tuple, client  # noqa: F401


@pytest.mark.asyncio
async def test_listing_chat_bindings_does_not_scan_the_same_material_table_per_chat(
    client: httpx.AsyncClient, kb_app: Any,
) -> None:
    kb = kb_app.state.runtime.kb
    library_id = kb.require().library_id
    stamp = "2026-12-27T15:00:00Z"
    folder = kb.create_folder("Синтетические материалы")
    with kb.db.write() as db:
        db.executemany(
            "INSERT INTO materials (id, folder_id, kind, status, title, rel_dir, source_file, created_at) "
            "VALUES (?, ?, 'note', 'ready', ?, ?, 'sample.md', ?)",
            [(f"mat-{i}", folder.id, f"Материал {i}", f"sample/{i}", stamp) for i in range(1000)],
        )
        db.executemany(
            "INSERT INTO chat_threads (id, title, engine, created_at, updated_at) "
            "VALUES (?, ?, 'opencode', ?, ?)",
            [(f"chat-{i}", f"Chat {i}", stamp, stamp) for i in range(500)],
        )
        db.executemany(
            "INSERT INTO bb_chat_bindings (chat_id, thread_id, project_id, host_id, provider_id, library_id, scope, scope_generation) "
            "VALUES (?, ?, 'project-a', 'host-a', 'acp-opencode', ?, '{\"kind\":\"all\"}', 'one')",
            [(f"chat-{i}", f"thread-{i}", library_id) for i in range(500)],
        )
        db.executemany(
            "INSERT INTO chat_search_rules (chat_id, rules, updated_at) VALUES (?, '{\"mode\":\"materials\"}', ?)",
            [(f"chat-{i}", stamp) for i in range(500)],
        )
    counts = Counter()

    def trace(statement: str) -> None:
        if not statement.startswith("SELECT"):
            return
        counts["select"] += 1
        if statement.startswith("SELECT id, folder_id FROM materials"):
            counts["all_materials"] += 1

    with kb.db.read() as db:
        db.set_trace_callback(trace)
    started = perf_counter()
    try:
        reply = await client.get(f"{CONTROL}/bindings?include_archived=true", headers=MAIN)
    finally:
        with kb.db.read() as db:
            db.set_trace_callback(None)
    elapsed_ms = (perf_counter() - started) * 1000
    assert reply.status_code == 200
    assert len(reply.json()["bindings"]) == 500
    assert counts["all_materials"] <= 1
