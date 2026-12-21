"""Production chat approval, catalog request and result provenance with a mock network."""
from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from typing import Any

import httpx
import pytest

from skaz.knowledge.agents.tools import ToolContext, ToolInputError, ToolOutcome, ToolRegistry
from skaz.knowledge.api.chats import web_search_part
from skaz.knowledge.ids import utc_now
from skaz.knowledge.permissions.science_tools import SCIENCE_TOOL, science_search_tool
from skaz.knowledge.permissions.search_rules import ChatRules, WebRules
from skaz.knowledge.science import arxiv, crossref, openalex
from skaz.knowledge.science.client import ScienceGateway
from skaz.knowledge.service import KnowledgeService
from skaz.secrets import MemorySecretStore

from .test_b1_science import NOW, Bases, enable, fixture, fixture_json, ok_bytes, ok_json, status
from .test_bb_chat_mcp import _binding, _control, _mcp, _tuple
from .test_bb_chat_mcp import client as client
from .test_browser_policy import CONTEXT, BrowserChat
from .test_web_read import payload

WORK = "W4400000001"
DOI = "10.1234/agents.2024.001"
ABS = "https://arxiv.org/abs/2401.01234"


class CatalogChat(BrowserChat):
    def __init__(self, ready: KnowledgeService, bases: Bases, gateway: ScienceGateway) -> None:
        super().__init__(ready)
        self.bases = bases
        self.gateway = gateway
        tool = science_search_tool(gateway, self.broker, self.rules, self.runs.get, approval_timeout_s=5)
        self.registry = ToolRegistry(ready, (tool,))

    async def call(self, query: str, **options: Any) -> ToolOutcome:
        return await self.registry.call(SCIENCE_TOOL, {"query": query, **options}, CONTEXT)


@pytest.fixture
async def catalog(ready: KnowledgeService) -> AsyncIterator[CatalogChat]:
    bases = Bases(ready)
    async with httpx.AsyncClient(transport=httpx.MockTransport(bases.handle)) as http:
        gateway = ScienceGateway(ready, MemorySecretStore(), http, now=lambda: NOW)
        await enable(gateway)
        yield CatalogChat(ready, bases, gateway)


async def test_approval_before_query_and_verified_links_only(catalog: CatalogChat) -> None:
    item = fixture_json("openalex_work_open.json")
    item["locations"][0]["landing_page_url"] += "v2"
    catalog.bases.on(openalex.API_HOST, "/works", ok_json({"results": [
        item, {**item, "id": "W111"}, {"id": "W112", "title": "Blocked", "primary_location": {
            "landing_page_url": "https://denied.example.com/private",
        }},
    ]}))
    catalog.rules.set_global(WebRules(only_on=True, only=("arxiv.org",)))
    task = asyncio.create_task(catalog.call(' retrieval  ("documents") '))
    await asyncio.wait_for(catalog.asked.wait(), 3)
    card = catalog.records[0]
    assert card.status == "pending" and card.query == "[api.openalex.org] search retrieval documents"
    shown = web_search_part(card).model_dump()
    assert card.allowed_domains == ("arxiv.org",) and shown["call_id"] is None and shown["science"]
    assert not catalog.bases.requests
    await catalog.broker.decide(card.id, "allow")
    result = await task
    answer = payload(result)
    assert catalog.bases.hosts() == [openalex.API_HOST]
    assert catalog.bases.requests[0].url.params["search"] == "retrieval documents"
    assert catalog.bases.journal_at_send == [["sent"]]
    entries, _ = catalog.gateway.store.journal(None, 10)
    assert entries[0].run_id == "run" and entries[0].payload.topics == ["retrieval documents"]
    assert catalog.gateway.store.work("W112") is None
    assert answer["hidden_by_rules"] == 1
    work, = answer["links"]
    assert work["url"] == ABS and work["alternate_url"] == "https://arxiv.org/html/2401.01234"
    assert work["openalex_id"] == WORK and work["source_type"] == "preprint"
    assert work["arxiv_id"] == "2401.01234" and work["published_at"] == "2024"
    assert work["arxiv_version"] == "v2" and work["is_retracted"] is False
    saved = catalog.broker.get(card.id)
    assert saved.execution == "done"
    for text in [result.text, repr(saved.links)]:
        assert "denied.example" not in text and "repository.example" not in text and "Blocked" not in text
    for url in (work["url"], work["alternate_url"]):
        assert await catalog.policy.approved(ToolContext("later"), url) == saved
        with pytest.raises(ToolInputError):
            await catalog.policy.approved(ToolContext("other"), url)
    catalog.rules.set_global(WebRules(never=("arxiv.org",)))
    with pytest.raises(ToolInputError):
        await catalog.policy.approved(CONTEXT, ABS)


async def test_checked_doi_across_catalogs_no_automatic_fanout(catalog: CatalogChat) -> None:
    catalog.grant()
    work = fixture_json("crossref_work.json")["message"]
    catalog.bases.on(crossref.API_HOST, "/works", ok_json({"message": {
        "items": [{**work, "DOI": "10.1234/wrong"}, work],
    }}))
    result = await catalog.call(DOI.upper(), action="doi", provider="crossref")
    first, = payload(result)["links"]
    assert first["doi"] == DOI and first["url"] == f"https://doi.org/{DOI}"
    assert first["published_at"] == "2024-03" and first["authors"] == ["Ada Lovelace"]
    assert first["is_retracted"] is True
    assert "Agents check claims" not in result.text
    assert catalog.bases.hosts() == [crossref.API_HOST]
    catalog.bases.on(openalex.API_HOST, "/works", ok_json({"results": [
        {"id": "W11", "doi": "10.1234/wrong"}, {"id": "W12", "doi": DOI, "is_retracted": True},
    ]}))
    second, = payload(await catalog.call(first["doi"], action="doi"))["links"]
    assert second["openalex_id"] == "W12" and second["doi"] == first["doi"]
    assert second["is_retracted"] is True
    assert catalog.bases.hosts() == [crossref.API_HOST, openalex.API_HOST]
    assert all(req.url.params["filter"] == f"doi:{DOI}" for req in catalog.bases.requests)
    assert len({record.id for record in catalog.records}) == 2


async def test_arxiv_id_and_no_abstract_passed_as_read_text(catalog: CatalogChat) -> None:
    catalog.grant()
    feed = ok_bytes(fixture("arxiv_feed.xml"), "application/atom+xml")
    catalog.bases.on(arxiv.API_HOST, "/api/query", feed)
    result = await catalog.call("2401.01234", provider="arxiv", action="work")
    article, = payload(result)["links"]
    assert article["url"] == ABS and article["doi"] == "10.1234/published.2024.7"
    assert article["arxiv_version"] == "v3" and "is_retracted" not in article
    assert "We study retrieval" not in result.text
    assert catalog.bases.requests[0].url.params["id_list"] == "2401.01234"


@pytest.mark.parametrize(("action", "field"), [
    ("work", "ids.openalex"), ("citing", "cites"), ("related", "related_to"),
])
async def test_traversal_uses_seed_only(catalog: CatalogChat, action: str, field: str) -> None:
    catalog.grant()
    seed = {"id": "W1", "referenced_works": ["https://openalex.org/W33", "ignore this"]}
    item = fixture_json("openalex_work_open.json")
    catalog.bases.on(openalex.API_HOST, "/works", ok_json({"results": [seed, item]}))
    result = await catalog.call("W1", action=action, limit=1)
    row, = payload(result)["links"]
    assert catalog.bases.hosts() == [openalex.API_HOST]
    assert catalog.bases.requests[0].url.params["filter"] == f"{field}:W1"
    if action == "work":
        assert row["openalex_id"] == "W1" and row["referenced_ids"] == ["W33"]
    else:
        assert row["openalex_id"] == WORK and "referenced_ids" not in row


async def test_disabled_denied_and_invalid_never_send(catalog: CatalogChat) -> None:
    catalog.gateway.store.set_enabled(False, NOW)
    assert json.loads((await catalog.call("topic")).text)["reason"] == "science_consent_required"
    await enable(catalog.gateway)
    for action, query in [("doi", DOI + "|other"), ("doi", DOI + ",x"), ("search", "https://example.org"),
                          ("citing", "W1,W2"), ("work", "material-private"), ("search", "first\nsecond")]:
        assert (await catalog.call(query, action=action)).is_error
    assert (await catalog.call("topic", provider="arxiv", action="doi")).is_error
    assert (await catalog.call("topic", provider="somewhere")).is_error
    assert (await catalog.call("topic", limit=11)).is_error
    assert not catalog.records
    task = asyncio.create_task(catalog.call("topic"))
    await asyncio.wait_for(catalog.asked.wait(), 3)
    await catalog.broker.decide(catalog.records[0].id, "deny")
    assert json.loads((await task).text)["status"] == "denied"
    catalog.grant()
    for rules in [WebRules(never=("openalex.org",)), WebRules(only_on=True)]:
        catalog.rules.set_global(rules)
        assert json.loads((await catalog.call("topic")).text)["status"] == "denied"
    assert not catalog.bases.requests


async def test_stale_approval_does_not_book_openalex_budget(catalog: CatalogChat) -> None:
    task = asyncio.create_task(catalog.call("topic"))
    await asyncio.wait_for(catalog.asked.wait(), 3)
    catalog.rules.set_global(WebRules(only_on=True, only=("arxiv.org",)))
    await catalog.broker.decide(catalog.records[0].id, "allow")
    assert (await task).is_error
    assert catalog.gateway.store.spent_today(NOW) == 0 and not catalog.bases.requests


async def test_once_lifts_only_for_one_search_but_never_exclusions_remain(catalog: CatalogChat) -> None:
    catalog.grant()
    catalog.rules.set_global(WebRules(only_on=True, only=("other.org",), never=("arxiv.org",)))
    catalog.rules.set_chat("chat", ChatRules(everywhere_once=True))
    item = fixture_json("openalex_work_open.json")
    catalog.bases.on(openalex.API_HOST, "/works", ok_json({"results": [item]}))
    first, = payload(await catalog.call("topic"))["links"]
    assert first["url"] == "https://repository.example.edu/handle/42"
    assert first["alternate_url"] == "https://repository.example.edu/files/42.pdf"
    assert payload(await catalog.call("topic"))["links"] == []


@pytest.mark.parametrize("revoke", ["run", "rules", "consent"])
async def test_recheck_after_pacing(catalog: CatalogChat, revoke: str) -> None:
    catalog.grant()

    async def during_wait(_: float) -> None:
        if revoke == "run":
            catalog.runs.pop("run")
        elif revoke == "rules":
            catalog.rules.set_global(WebRules(never=("arxiv.org",)))
        else:
            catalog.gateway.store.set_enabled(False, NOW)

    transport = catalog.gateway.transport
    transport.sleep = during_wait
    transport.monotonic = lambda: 1.0
    transport._last["arxiv"] = 0.0
    result = await catalog.call("topic", provider="arxiv")
    assert result.is_error and not catalog.bases.requests
    assert catalog.records[-1].execution == "error"


async def test_no_redirect_or_fallback_and_budget_respected(catalog: CatalogChat) -> None:
    catalog.grant()
    catalog.bases.on(openalex.API_HOST, "/works", status(302, location="https://evil.example.com"))
    assert json.loads((await catalog.call("topic")).text)["reason"] == "provider_unavailable"
    assert catalog.gateway.store.spent_today(NOW) == openalex.COST_SEARCH
    catalog.gateway.store.reserve(0.099, openalex.ALLOWANCE_KEYLESS, NOW)
    limited = json.loads((await catalog.call("topic")).text)
    assert limited["reason"] == "openalex_daily_limit" and limited["retry_at"]
    assert catalog.bases.hosts() == [openalex.API_HOST]
    assert catalog.records[-1].execution == "error"


async def test_registered_chat_and_bb_share_the_same_approval_and_gateway(
    client: httpx.AsyncClient, kb_client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from .test_bb_turn_receipts import _compose, _dispatch

    runtime = kb_app.state.runtime
    assert runtime.kb_tools.get(SCIENCE_TOOL) is not None
    fields = _tuple()
    binding = await _binding(client, fields, {"kind": "all"})
    activation = await _control(client, "activate", {**fields, "request_id": "science"})
    grant = activation.json()["grant"]
    listing = await _mcp(client, grant, fields["thread_id"], "tools/list")
    entry, = [tool for tool in listing.json()["result"]["tools"] if tool["name"] == SCIENCE_TOOL]
    assert entry["annotations"]["openWorldHint"]
    await enable(runtime.kb_science)
    runtime.kb_web.store.grant(fields["chat_id"], utc_now())
    bases = Bases(runtime.kb)
    bases.on(openalex.API_HOST, "/works", ok_json({"results": [fixture_json("openalex_work_open.json")]}))
    async with httpx.AsyncClient(transport=httpx.MockTransport(bases.handle)) as http:
        monkeypatch.setattr(runtime.kb_science.transport, "http", http)
        call = {"name": SCIENCE_TOOL, "arguments": {"query": "retrieval"}}
        # An active BB connection by itself no longer grants an unbound search.
        closed = (await _mcp(client, grant, fields["thread_id"], "tools/call", call)).json()["result"]
        assert closed["isError"] and "RESEARCH_INACTIVE" in closed["content"][0]["text"]
        assert bases.hosts() == []
        assert (await _compose(client, fields, "research", "Why does retrieval work?")).is_success
        assert (await _dispatch(client, fields, activation.json(), "research")).is_success
        answer = await _mcp(client, grant, fields["thread_id"], "tools/call", call)
    result = answer.json()["result"]
    assert not result["isError"] and ABS in result["content"][0]["text"]
    assert bases.hosts() == [openalex.API_HOST]
    assert runtime.kb_web.store.approved_result(fields["chat_id"], ABS).science
    (search,) = (await runtime.kb_explore.searches()).items
    paused = await runtime.kb_explore.settled(search.id)
    assert paused.stop_reason == "needs_check"
    response = await kb_client.get("/kb/paper/explore/searches", params={"chat_id": fields["chat_id"]})
    (row,) = response.json()["items"]
    assert row["id"] == search.id and row["chat_id"] == fields["chat_id"]
    assert row["chat_title"] == binding["title"] and row["found"] == 1
