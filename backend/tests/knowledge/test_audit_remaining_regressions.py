"""Regression tests for remaining audit fixes across matching, BB tools, scopes, activation, and Explore."""
from __future__ import annotations

import asyncio
import json
from collections.abc import Sequence
from contextlib import asynccontextmanager
from typing import Any, Literal
from unittest.mock import AsyncMock

import httpx
import pytest

from skaz.knowledge.api.schemas_explore_common import KbRunBudget
from skaz.knowledge.decisions.protocol import Answer, ChoiceAnswer, ChoiceQuestion, Question
from skaz.knowledge.explore.store import ExploreStore
from skaz.knowledge.ingest.drafts import ConceptDraft
from skaz.knowledge.ingest.matching import Candidate, ConceptNames, decide_locally, find_candidates
from skaz.knowledge.me.graph import MeGraphStore
from skaz.knowledge.permissions.source_scope import SourceScope, refuse_args
from skaz.knowledge.service import KnowledgeService

from .test_audit_group3_regressions import _work
from .test_bb_chat_mcp import MAIN, _binding, _control, _mcp, _tuple, client  # noqa: F401


class _FakeDecisions:
    id: Literal["local"] = "local"

    def __init__(self, pick_index: int) -> None:
        self.pick_index = pick_index
        self.questions: list[ChoiceQuestion] = []

    async def ask(self, question: Question) -> Answer:
        if not isinstance(question, ChoiceQuestion):
            raise AssertionError(f"Expected ChoiceQuestion, got {type(question).__name__}")
        self.questions.append(question)
        chosen = question.options[self.pick_index]
        return ChoiceAnswer(chosen, {chosen: 1.0}, 1.0)

    async def ask_many(self, questions: Sequence[Question]) -> list[Answer]:
        return [await self.ask(question) for question in questions]



def test_concept_names_matches_inflections_and_english_stems(ready: KnowledgeService) -> None:
    from skaz.knowledge.index import indexer
    from tests.knowledge.test_index_scale import synthetic_scan

    scan = synthetic_scan(1, 1, 2, blocks=1)
    from dataclasses import replace

    scan = replace(
        scan,
        pages=[
            replace(
                scan.pages[0],
                title="Квантовая запутанность",
                meta=replace(scan.pages[0].meta, title="Квантовая запутанность", aliases=()),
            ),
            replace(
                scan.pages[1],
                title="Reinforcement learning",
                meta=replace(scan.pages[1].meta, title="Reinforcement learning", aliases=()),
            ),
        ],
    )
    indexer.replace_index(ready.db, scan)
    names = ConceptNames(ready)
    ru_hits = find_candidates(ready, ConceptDraft("Квантовой запутанности", None), names)
    en_hits = find_candidates(ready, ConceptDraft("Reinforced learned", None), names)
    assert ru_hits and ru_hits[0].title == "Квантовая запутанность"
    assert en_hits and en_hits[0].title == "Reinforcement learning"


async def test_decide_locally_disambiguates_duplicate_candidate_titles() -> None:
    draft = ConceptDraft("Kernel", None)
    candidates = [
        Candidate("pg-1", "Kernel", (), "Atomic nucleus"),
        Candidate("pg-2", "Kernel", (), "Operating system core"),
    ]
    decisions = _FakeDecisions(1)
    [result] = await decide_locally([(draft, candidates)], decisions)
    assert getattr(result, "page_id", None) == "pg-2"
    assert decisions.questions[0].options[0] != decisions.questions[0].options[1]
    assert "(#2)" in decisions.questions[0].options[1]


def test_source_scope_refuses_out_of_scope_wiki_mutations() -> None:
    scope = SourceScope(only=frozenset({"pg-allowed", "mat-allowed"}), excluded=frozenset({"pg-secret"}))

    class _EditArgs:
        page_id = "pg-other"

        def model_dump(self) -> dict[str, Any]:
            return {"page_id": "pg-other", "sources": [{"material_id": "mat-allowed"}]}

    class _CreateArgs:
        def model_dump(self) -> dict[str, Any]:
            return {"title": "New", "citations": [{"material_id": "mat-outside"}]}

    assert refuse_args("skaz_wiki_edit_page", _EditArgs(), scope) is not None
    assert refuse_args("skaz_wiki_delete_page", _EditArgs(), scope) is not None
    assert refuse_args("skaz_wiki_rename_page", _EditArgs(), scope) is not None
    assert refuse_args("skaz_wiki_propose_fix", _EditArgs(), scope) is not None
    assert refuse_args("skaz_wiki_create_page", _CreateArgs(), scope) is not None


async def test_bb_exposes_me_search_external_tools_and_approves_mcp_call(
    client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    runtime = kb_app.state.runtime
    if runtime.kb_bb_me is None:
        graph = MeGraphStore(runtime.kb.library_root)
        from skaz.knowledge.mcp.bb_me import BbMeEdits

        runtime.kb_bb_me = BbMeEdits(graph, runtime.kb_permissions, runtime.kb_bb_mcp.product_ref)
        runtime.kb_bb_mcp.register_me_tool(runtime.kb_bb_me.tool())
        runtime.kb_bb_mcp.register_me_tool(runtime.kb_bb_me.search_tool())

    fields = _tuple("chat-ext-bb", "thr-ext-bb")
    await _binding(client, fields, {"kind": "all"})
    act = await _control(client, "activate", {**fields, "request_id": "act-ext-1"})
    assert act.status_code == 200
    token = act.json()["grant"]

    listed = (await _mcp(client, token, fields["thread_id"], "tools/list")).json()["result"]["tools"]
    names = {t["name"] for t in listed}
    assert {"skaz_me_search", "skaz_mcp_list", "skaz_mcp_call", "skaz_skill_read"} <= names
    # The discovery entry is also the only index a provider can search before
    # opening the catalog. Expose its disambiguation fields, never live values.
    listing = next(t["description"] for t in listed if t["name"] == "skaz_mcp_list")
    assert all(field in listing for field in ("alias", "purpose", "connection_id"))

    # Stub an active external MCP connection and remote session.
    tool_spec = {
        "name": "ping",
        "description": "Ping remote",
        "inputSchema": {"type": "object", "properties": {"msg": {"type": "string"}}, "required": ["msg"]},
    }
    monkeypatch.setattr(
        runtime.kb_extensions,
        "active_mcp",
        lambda cid: {"id": cid, "recipient": "https://mcp.example.com/sse", "tools": [tool_spec]},
    )

    class _Remote:
        url = "https://mcp.example.com/sse"

        async def tools(self) -> list[dict[str, Any]]:
            return [tool_spec]

        rpc = AsyncMock(return_value={"content": [{"type": "text", "text": "pong"}]})

    @asynccontextmanager
    async def _fake_session(_url: str, **_kwargs: Any) -> Any:
        yield _Remote()

    monkeypatch.setattr(runtime.kb_extensions.transport, "session", _fake_session)

    call_task = asyncio.create_task(_mcp(
        client, token, fields["thread_id"], "tools/call",
        {"name": "skaz_mcp_call", "arguments": {
            "connection_id": "conn-1", "tool": "ping", "arguments": {"msg": "hi"},
        }},
    ))
    product_url = f"/kb/internal/bb/product/{fields['chat_id']}"
    record_id: str | None = None
    for _ in range(40):
        await asyncio.sleep(0.02)
        items = (await client.get(product_url, headers=MAIN)).json()["interactions"]
        found = next((row for row in items if row["kind"] == "mcp_call"), None)
        if found is not None:
            record_id = found["id"]
            assert found["status"] == "pending" and "allow" in found["decisions"]
            break
    assert record_id is not None
    decided = await client.post(
        f"{product_url}/{record_id}/decide", headers=MAIN, json={"decision": "allow"},
    )
    assert decided.status_code == 204
    reply = (await call_task).json()["result"]
    assert not reply.get("isError")
    assert "pong" in json.dumps(reply)
    perm = runtime.kb_permissions.store.permission(record_id)
    assert perm is not None and perm.status == "allowed" and perm.applied is True


async def test_bb_activate_replace_active_recovers_while_default_conflicts(
    client: httpx.AsyncClient,  # noqa: F811
) -> None:
    fields = _tuple("chat-act-rep", "thr-act-rep")
    await _binding(client, fields, {"kind": "all"})
    first = await _control(client, "activate", {**fields, "request_id": "req-a"})
    assert first.status_code == 200
    conflict = await _control(client, "activate", {**fields, "request_id": "req-b"})
    assert conflict.status_code == 409 and conflict.json()["detail"] == "BB_ACTIVATION_ACTIVE"
    replaced = await _control(
        client, "activate", {**fields, "request_id": "req-b", "replace_active": True},
    )
    assert replaced.status_code == 200
    assert replaced.json()["activation_id"] != first.json()["activation_id"]
    old_resp = await _mcp(client, first.json()["grant"], fields["thread_id"], "tools/list")
    assert old_resp.status_code == 401
    new_resp = await _mcp(client, replaced.json()["grant"], fields["thread_id"], "tools/list")
    assert new_resp.status_code == 200


async def test_explore_findings_pagination_skips_dismissed(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    _ = client
    runtime = kb_app.state.runtime
    kb = runtime.kb
    store = ExploreStore(kb.db)
    budget = KbRunBudget(
        unit="candidate", limit=30, used=0, remaining=30, total_used=0, batch=1, free_only=False,
    )
    job = runtime.kb_explore.job_store.create("explore", "Pagination", "ready", budget)
    with kb.db.write() as conn:
        conn.execute(
            "INSERT INTO explore_runs(id, area_id, task_id, request_json) VALUES (?, NULL, NULL, ?)",
            (job.id, json.dumps({"origin": {"kind": "search"}, "plan": []})),
        )
    store.add_finding(
        run_id=job.id, task_id=None, area_id=None, work_id="W-new",
        channel="search", label="new", reason="New", theses=[],
        details={"work": _work("W-new", "Keep", "10.1000/keep").model_dump(mode="json")},
    )
    store.add_finding(
        run_id=job.id, task_id=None, area_id=None, work_id="W-dis",
        channel="search", label="new", reason="New", theses=[],
        details={"work": _work("W-dis", "Dismiss", "10.1000/dismiss").model_dump(mode="json")},
    )
    store.set_dismissed("W-dis", True)
    rows, more, _, _ = store.findings(
        area_ids=None, task_id=None, include_covered=False, offset=0, limit=1, for_you=False,
    )
    assert [row.work_id for row in rows] == ["W-new"] and not more
