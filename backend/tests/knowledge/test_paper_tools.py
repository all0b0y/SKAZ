"""Paper's short undo window for profile-local tools. No external servers or credentials."""

from __future__ import annotations

import asyncio
import json
import re
from pathlib import Path
from typing import cast

import httpx
import pytest
from fastapi import FastAPI

from skaz.knowledge.errors import NotFound
from skaz.knowledge.extensions import service as extensions
from skaz.knowledge.extensions.service import Extensions
from skaz.knowledge.ids import new_id
from skaz.knowledge.service import KnowledgeService

TOOLS = "/kb/settings/tools"
PAPER = "/kb/paper/tools"


@pytest.fixture
def tools(kb_app: FastAPI) -> Extensions:
    return cast(Extensions, kb_app.state.runtime.kb_extensions)


def _seed(tools: Extensions, name: str, *, ident: str = "", legacy: bool = False) -> str:
    """Already-installed offline MCP catalog or an old inline skill without a description."""
    ident = ident or new_id("ext")
    kind = "skill" if legacy else "mcp"
    url = f"https://example.invalid/{name}"
    details = {"kind": kind, "name": name, "recipient": url, "tools": [{"name": "list_books"}]}
    with tools.kb.db.write() as db:
        db.execute(
            "INSERT INTO external_tools(id,kind,url,details,instructions) VALUES(?,?,?,?,?)",
            (ident, kind, url, json.dumps(details), "Original legacy instructions." if legacy else ""),
        )
    return ident


def _rows(tools: Extensions) -> list[tuple[object, ...]]:
    with tools.kb.db.read() as db:
        return [tuple(row) for row in db.execute("SELECT rowid,* FROM external_tools ORDER BY rowid")]


async def _remove(client: httpx.AsyncClient, ident: str) -> dict[str, str]:
    reply = await client.delete(f"{PAPER}/{ident}")
    assert reply.status_code == 200
    data = reply.json()
    assert set(data) == {"undo_id"}
    assert re.fullmatch(r"[A-Za-z0-9_-]{32}", data["undo_id"])
    return {"undo_id": data["undo_id"]}


async def test_skill_without_source_retains_exact_bytes_name_order_and_inactive_state(
    kb_client: httpx.AsyncClient, tools: Extensions, tmp_path: Path,
) -> None:
    _seed(tools, "first")
    file = tmp_path / "SKILL.md"
    file.write_text("---\nname: study-plan\ndescription: Structure notes.\n---\nKeep headings.\n", "utf-8")
    ticket = await kb_client.post(TOOLS + "/check", json={"url": file.as_uri(), "kind": "skill"})
    assert ticket.status_code == 200
    added = await kb_client.post(TOOLS, json={
        "url": file.as_uri(), "check_id": ticket.json()["check_id"], "acknowledge_unverified": True,
    })
    assert added.status_code == 201
    ident = added.json()["id"]
    file.unlink()
    assert (await kb_client.patch(f"{TOOLS}/{ident}", json={"active": False})).status_code == 200
    _seed(tools, "last")
    original = _rows(tools)
    ticket_data = await _remove(kb_client, ident)
    assert _rows(tools) == original[:1] + original[2:]
    path = f"{PAPER}/{ident}/undo"
    restored = await kb_client.post(path, json=ticket_data)
    assert restored.status_code == 204 and not restored.content
    assert _rows(tools) == original
    item = next(s for s in (await kb_client.get(TOOLS)).json()["skills"] if s["id"] == ident)
    assert item["name"] == "study-plan" and item["active"] is False
    assert "instructions" not in item
    assert (await kb_client.post(path, json=ticket_data)).status_code == 404


async def test_mcp_undo_is_bound_to_profile_item_and_one_use(
    kb_client: httpx.AsyncClient, tools: Extensions, tmp_path: Path,
) -> None:
    ident = _seed(tools, "library")
    second = _seed(tools, "calendar")
    before = _rows(tools)
    ticket = await _remove(kb_client, ident)
    path = f"{PAPER}/{ident}/undo"
    assert (await kb_client.post(f"{PAPER}/{second}/undo", json=ticket)).status_code == 404
    assert (await kb_client.post(path, json={"undo_id": "x" * 32})).status_code == 404
    assert (await kb_client.post(path, json={**ticket, "active": False})).status_code == 422
    assert (await kb_client.post(path, json={})).status_code == 422
    docs = tmp_path / "documents-other"
    docs.mkdir()
    profile = KnowledgeService(tmp_path / "other", documents_dir=docs, documents_sandbox=docs)
    try:
        other = Extensions(profile)
        with pytest.raises(NotFound):
            await other.undo_removal(ident, ticket["undo_id"])
        assert not _rows(other)
    finally:
        profile.close()
    assert _rows(tools) == before[1:]
    attempts = await asyncio.gather(*(kb_client.post(path, json=ticket) for _ in range(2)))
    assert sorted(result.status_code for result in attempts) == [204, 404]
    assert _rows(tools) == before


@pytest.mark.parametrize("reuse_id", [False, True])
async def test_reinstallation_or_id_collision_never_overwrites_current_data(
    kb_client: httpx.AsyncClient, tools: Extensions, reuse_id: bool,
) -> None:
    ident = _seed(tools, "books")
    ticket = await _remove(kb_client, ident)
    if reuse_id:
        _seed(tools, "another-source", ident=ident)
    else:
        _seed(tools, "books")
    replacement = _rows(tools)
    path = f"{PAPER}/{ident}/undo"
    assert (await kb_client.post(path, json=ticket)).status_code == 409
    assert (await kb_client.post(path, json=ticket)).status_code == 404
    assert _rows(tools) == replacement


async def test_reused_row_number_keeps_both_tools(kb_client: httpx.AsyncClient, tools: Extensions) -> None:
    ident = _seed(tools, "books")
    (original,) = _rows(tools)
    ticket = await _remove(kb_client, ident)
    _seed(tools, "calendar")
    (newer,) = _rows(tools)
    assert newer[0] == original[0]
    assert (await kb_client.post(f"{PAPER}/{ident}/undo", json=ticket)).status_code == 204
    first, last = _rows(tools)
    assert first == newer and last[1:] == original[1:]


async def test_expiry_releases_snapshot_without_more_requests(
    kb_client: httpx.AsyncClient, tools: Extensions, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(extensions, "PAPER_UNDO_SECONDS", 0.0)
    ident = _seed(tools, "expired")
    ticket = await _remove(kb_client, ident)
    # Let the zero-delay callback run before checking the buffer, without waiting on wall time.
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    assert not tools._removals
    assert (await kb_client.post(f"{PAPER}/{ident}/undo", json=ticket)).status_code == 404
    assert not _rows(tools)


async def test_capacity_evicts_oldest_only(
    kb_client: httpx.AsyncClient, tools: Extensions, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(extensions, "PAPER_UNDO_LIMIT", 1)
    first, last = _seed(tools, "books"), _seed(tools, "notes")
    old = await _remove(kb_client, first)
    current = await _remove(kb_client, last)
    assert (await kb_client.post(f"{PAPER}/{first}/undo", json=old)).status_code == 404
    assert (await kb_client.post(f"{PAPER}/{last}/undo", json=current)).status_code == 204


@pytest.mark.parametrize("paper", [True, False])
async def test_private_routes_and_existing_deletion_keep_legacy_history(
    kb_client: httpx.AsyncClient, kb_app: FastAPI, tools: Extensions, paper: bool,
) -> None:
    assert not any(path.startswith(PAPER) for path in kb_app.openapi()["paths"])
    ident = _seed(tools, "legacy", legacy=True)
    base = PAPER if paper else TOOLS
    reply = await kb_client.delete(f"{base}/{ident}")
    assert reply.status_code == (200 if paper else 204)
    if not paper:
        assert not reply.content and not tools._removals
    assert not _rows(tools)
    assert tools.skill_session_state() == (frozenset(), True)
    assert (await kb_client.delete(f"{base}/{ident}")).status_code == 404
    assert (await kb_client.delete(f"{base}/humanizer")).status_code == 404
