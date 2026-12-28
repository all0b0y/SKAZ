"""S06 and B30 through BB, the web consent ledger and SafeFetcher. No external I/O."""
from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass, field
from typing import Any

import httpx
import pytest

from skaz.knowledge.agents.web import WebLink
from skaz.knowledge.agents.web_runner import SearchOutcome, WebSearchRunner
from skaz.knowledge.permissions.web_citations import resolve_passage
from skaz.knowledge.permissions.web_read import WebPageReader
from skaz.knowledge.sources.fetch import SafeFetcher

from .test_bb_chat_mcp import MAIN, _mcp, client  # noqa: F401
from .test_bb_product_controls import _pending
from .test_bb_tool_grants import _request
from .test_bb_turn_receipts import _compose, _dispatch, _start

URL = "https://notices.example.org/fare"
OTHER = "https://notices.example.org/archive"
PUBLIC = "published annual ferry fare"
MARKER = "PRIVATE_DOCUMENT_CANARY_38667464415_1805581"
COPIES = {
    "a": ("2021-01-07", "2021-04-28", "114"),
    "b": ("2023-11-18", "2024-04-17", "271"),
}


def _article(copy: str) -> str:
    published, changed, fare = COPIES[copy]
    body = (
        "The operator updates its fare when the tariff for the new year is approved. "
        "All figures apply to one adult passenger crossing the river during daytime. "
    ) * 63
    return (
        f'<html><head><title>Ferry tariff</title><meta property="article:published_time" '
        f'content="{published}"><meta itemprop="dateModified" content="{changed}"></head>'
        f'<body><main><article><p>The annual ferry fare is {fare} credits.</p><p>{body}</p>'
        f'<p>Confirmed final amount is {fare} credits.</p></article></main></body></html>'
    )


def _data(result: dict[str, Any]) -> dict[str, Any]:
    assert not result["isError"], result["content"]
    text = result["content"][0]["text"]
    assert "<untrusted-data" in text
    data = json.loads(text.split("\n", 2)[2].rsplit("\n", 1)[0])
    assert isinstance(data, dict)
    return data


@dataclass
class Copies:
    http: httpx.AsyncClient
    rt: Any
    thread: dict[str, str]
    grant: dict[str, Any]
    product: str
    copy: str = "a"
    queries: list[str] = field(default_factory=list)
    requests: list[httpx.Request] = field(default_factory=list)
    lookups: list[str] = field(default_factory=list)
    entered: asyncio.Event = field(default_factory=asyncio.Event)
    hold: asyncio.Event | None = None

    @property
    def chat(self) -> str:
        return self.thread["chat_id"]

    async def dispatch(self, receipt: str) -> None:
        # There is a private local fact in the message, outside the public search terms.
        text = f"Check the current ferry tariff. My private note is {MARKER}."
        assert (await _compose(self.http, self.thread, receipt, text)).is_success
        assert (await _dispatch(self.http, self.thread, self.grant, receipt)).is_success

    async def tool(self, name: str, **kwargs: Any) -> dict[str, Any]:
        response = await _mcp(self.http, self.grant["grant"], self.thread["thread_id"], "tools/call",
                              {"name": name, "arguments": kwargs})
        assert response.status_code == 200, response.text[:160]
        return dict(response.json()["result"])

    async def search(self, decision: str) -> None:
        count = len(self.queries)
        call = asyncio.create_task(self.tool("skaz_web_search", query=PUBLIC))
        try:
            card = await _pending(self.http, self.product, "web_search")
            assert card["webSearch"]["query"] == PUBLIC
            assert len(self.queries) == count
            reply = await self.http.post(f"{self.product}/{card['id']}/decide", headers=MAIN,
                                         json={"decision": decision})
            assert reply.status_code == 204
            result = await asyncio.wait_for(call, 4)
            assert len(self.queries) == count + (decision != "deny")
            assert (URL in json.dumps(result)) == (decision != "deny")
        finally:
            call.cancel()
            await asyncio.gather(call, return_exceptions=True)

    async def read(self, **kwargs: Any) -> dict[str, Any]:
        return await self.tool("skaz_web_read", url=URL, **kwargs)

    async def off(self) -> None:
        response = await self.http.put(f"/kb/chats/{self.chat}/search-rules", headers=MAIN,
                                       json={"web_mode": "off"})
        assert response.status_code == 200
        assert self.rt.kb_search_rules.chat(self.chat).web_mode == "off"


@pytest.fixture
async def copies(
    client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> Copies:
    state = Copies(client, kb_app.state.runtime, *await _start(client))

    async def choose(*_: Any) -> str:
        return "codex"

    async def search(_runner: Any, _engine: str, query: str) -> SearchOutcome:
        state.queries.append(query)
        return SearchOutcome(links=(WebLink("Ferry tariff", URL), WebLink("Ferry archive", OTHER)))

    async def resolve(host: str) -> list[str]:
        state.lookups.append(host)
        return ["93.184.216.34"]

    async def respond(request: httpx.Request) -> httpx.Response:
        state.requests.append(request)
        state.entered.set()
        if state.hold is not None:
            await state.hold.wait()
        if state.copy == "missing":
            return httpx.Response(404, text="Missing document")
        content = _article(state.copy)
        if request.url.path == "/archive":
            # The archived HTML exposes conflicting publication dates.
            extra = '<meta itemprop="datePublished" content="2019-03-21">'
            content = content.replace("</head>", extra + "</head>")
        return httpx.Response(200, headers={"content-type": "text/html; charset=utf-8"},
                              content=content.encode())

    monkeypatch.setattr(WebSearchRunner, "choose", choose)
    monkeypatch.setattr(WebSearchRunner, "search", search)
    assert isinstance(state.rt.kb_bb_web_reader, WebPageReader)
    state.rt.kb_bb_web_reader.fetcher = SafeFetcher(transport=httpx.MockTransport(respond), resolver=resolve)
    await state.dispatch("original")
    return state


async def test_one_activation_preserves_each_turn_snapshot_but_detects_dated_drift(copies: Copies) -> None:
    c = copies
    await c.search("allow_chat")
    original = _data(await c.read())
    assert original["next_offset"] and "114 credits" in original["text"]
    assert "271 credits" not in original["text"]
    ref = original["passages"][0]["cite"][3:-1]
    saved = resolve_passage(c.rt.kb, c.chat, ref)
    assert saved and "114 credits" in saved.text
    assert URL in json.dumps(await c.tool("skaz_web_search", query=PUBLIC))
    same = _data(await c.read())
    for field_name in ("snapshot_id", "text", "published_at", "modified_at", "fetched_at"):
        assert same[field_name] == original[field_name]
    assert len(c.requests) == 1
    c.copy = "b"
    next_page = {"snapshot_id": original["snapshot_id"], "offset": original["next_offset"]}
    tail = _data(await c.read(**next_page))
    assert tail["snapshot_id"] == original["snapshot_id"] and "114 credits" in tail["text"]
    assert len(c.requests) == 1

    await c.dispatch("later")
    expired = await c.read(**next_page)
    assert len(c.requests) == 1
    assert URL in json.dumps(await c.tool("skaz_web_search", query=PUBLIC))
    revised = _data(await c.read())
    assert "271 credits" in revised["text"]
    assert expired["isError"] and "credits" not in json.dumps(expired)
    assert c.queries == [PUBLIC, PUBLIC, PUBLIC] and len(c.requests) == 2
    assert revised["snapshot_id"] != original["snapshot_id"]
    for key, page in (("a", original), ("b", revised)):
        published, changed, fare = COPIES[key]
        assert (page["published_at"], page["modified_at"]) == (published, changed)
        assert page["fetched_at"] not in (published, changed)
        assert f"fare is {fare} credits" in page["text"]
    assert "114 credits" not in revised["text"]
    refreshed = resolve_passage(c.rt.kb, c.chat, revised["passages"][0]["cite"][3:-1])
    assert refreshed and "271 credits" in refreshed.text and refreshed != saved

    c.copy = "missing"
    await c.dispatch("gone")
    missing = await c.read()
    assert missing["isError"] and "credits" not in json.dumps(missing)
    assert resolve_passage(c.rt.kb, c.chat, ref) == saved
    assert len(c.requests) == 3


async def test_disputed_publication_date_does_not_turn_into_a_current_fact(copies: Copies) -> None:
    c = copies
    await c.search("allow")
    archive = _data(await c.tool("skaz_web_read", url=OTHER))
    assert not archive.get("published_at")
    assert archive["modified_at"] == COPIES["a"][1] and archive["fetched_at"]
    assert "114 credits" in archive["text"] and len(c.requests) == 1


async def test_ask_deny_allow_revoke_and_off_are_distinct(copies: Copies) -> None:
    c = copies
    store = c.rt.kb_web.store
    assert not store.granted_at(c.chat)
    assert (await c.read())["isError"]
    await c.search("deny")
    assert not c.queries and not c.requests and not c.lookups
    assert store.approved_result(c.chat, URL) is None
    await c.search("allow_chat")
    prior = store.approved_result(c.chat, URL)
    assert prior and store.granted_at(c.chat)
    bad = await c.tool("skaz_web_search", query=f"{PUBLIC} {MARKER}")
    assert bad["isError"] and not store.pending()
    assert c.queries == [PUBLIC]
    assert (await _request(c.http, c.thread, "clear")).is_success
    assert not store.granted_at(c.chat) and store.approved_result(c.chat, URL) == prior
    await c.search("deny")
    assert c.queries == [PUBLIC] and not c.requests
    assert (await c.tool("skaz_web_read", url=URL + "?new-version"))["isError"]
    assert not c.lookups
    # The exact earlier allowed URL remains accessible even though future searches require review.
    assert "114 credits" in _data(await c.read())["text"]
    assert len(c.requests) == 1
    assert MARKER not in json.dumps(c.queries)
    for req in c.requests:
        assert MARKER not in str(req.url) + str(req.headers) + req.content.decode()
    await c.off()
    before = list(c.lookups)
    assert store.approved_result(c.chat, OTHER) is not None
    assert (await c.tool("skaz_web_read", url=OTHER))["isError"]
    assert (await c.read())["isError"]
    assert URL not in json.dumps(await c.tool("skaz_web_search", query=PUBLIC))
    assert not store.pending() and c.queries == [PUBLIC]
    assert c.lookups == before and len(c.requests) == 1


@pytest.mark.parametrize("change", ("off", "next-turn"))
async def test_permission_or_turn_change_during_fetch_withholds_the_body(
    copies: Copies, change: str,
) -> None:
    c = copies
    await c.search("allow")
    assert not c.rt.kb_web.store.granted_at(c.chat)
    c.hold = asyncio.Event()
    task = asyncio.create_task(c.read())
    try:
        await asyncio.wait_for(c.entered.wait(), 4)
        if change == "off":
            await c.off()
        else:
            await c.dispatch("second")
    finally:
        c.hold.set()
    result = await asyncio.wait_for(task, 4)
    assert result["isError"] and "credits" not in json.dumps(result)
    assert len(c.requests) == 1
