"""End-to-end broker, rules and SQLite checks. Replace only the browser's network operation."""
from __future__ import annotations

import asyncio

import pytest

from skaz.knowledge.agents.tools import ToolContext, ToolInputError
from skaz.knowledge.agents.web import WebLink, WebQuery
from skaz.knowledge.api.chats import web_search_part
from skaz.knowledge.chats.model import Chat
from skaz.knowledge.chats.store import ChatRepository
from skaz.knowledge.ids import utc_now
from skaz.knowledge.permissions.browser_policy import BrowserPolicy
from skaz.knowledge.permissions.search_rules import ChatRules, SearchRulesStore, WebRules
from skaz.knowledge.permissions.store import RunRef
from skaz.knowledge.permissions.waits import RunWaits
from skaz.knowledge.permissions.web_search import WebSearchBroker, WebSearchRecord, WebSearchStore
from skaz.knowledge.service import KnowledgeService

CONTEXT = ToolContext("run", "codex")
DOCS = "https://docs.python.org"
DDG = "https://duckduckgo.com/"
PAGE = DOCS + "/3/library/asyncio.html"
OTHER = "https://www.nasa.gov/moon"


class BrowserChat:
    def __init__(self, ready: KnowledgeService) -> None:
        for chat_id in ("chat", "other"):
            ChatRepository(ready.db).create(Chat(
                id=chat_id, title="Chat", title_auto=False, pinned=False, engine="codex", model=None,
                effort=None, recording_material_id=None, folder_ids=(), unread=False, last_preview="",
                created_at=utc_now(), updated_at=utc_now(),
            ))
        self.runs = {run: RunRef(run, chat, run, "codex")
                     for run, chat in (("run", "chat"), ("later", "chat"), ("other", "other"))}
        self.rules = SearchRulesStore(ready.db, ready.settings)
        self.rules.set_beta(True)
        self.broker = WebSearchBroker(WebSearchStore(ready.db), RunWaits(), rules=self.rules.active)
        self.broker.current, self.broker.spend = self.rules.active, self.rules.spend_once
        self.records: list[WebSearchRecord] = []
        self.asked = asyncio.Event()
        self.broker.listeners.extend([self.records.append, lambda _: self.asked.set()])
        self.policy = BrowserPolicy(self.broker, self.rules, self.runs.get, approval_timeout_s=5)
        self.terms: list[str] = []
        self.links = [WebLink("asyncio", PAGE), WebLink("Moon", OTHER)]

    async def execute(self, terms: str) -> list[WebLink]:
        self.terms.append(terms)
        return self.links

    def grant(self) -> None:
        self.broker.store.grant("chat", utc_now())


@pytest.fixture
def chat(ready: KnowledgeService) -> BrowserChat:
    return BrowserChat(ready)


async def test_approval_shows_recipient_but_browser_only_gets_terms(chat: BrowserChat) -> None:
    task = asyncio.create_task(chat.policy.search(CONTEXT, DOCS, "  asyncio  ", chat.execute))
    await asyncio.wait_for(chat.asked.wait(), 3)
    card = chat.records[0]
    assert card.status == "pending" and card.query == "[docs.python.org] asyncio"
    assert web_search_part(card).model_dump()["browser"] is True
    assert card.allowed_domains == ("docs.python.org",) and chat.terms == []
    await chat.broker.decide(card.id, "allow")
    result = await task
    assert chat.terms == ["asyncio"]
    assert result["status"] == "ok" and result["searched_with"] == "docs.python.org"
    assert [link["url"] for link in result["links"]] == [PAGE]
    saved = chat.broker.get(card.id)
    assert saved.execution == "done" and saved.links == (WebLink("asyncio", PAGE),)
    shown = web_search_part(saved).model_dump()
    assert shown["browser"] is True and shown["call_id"] is None


async def test_same_query_or_a_reused_call_id_does_not_label_a_native_card_as_browser(
    chat: BrowserChat,
) -> None:
    chat.grant()
    await chat.policy.search(CONTEXT, DOCS, "asyncio", chat.execute)
    browser = chat.records[-1]
    assert browser.call_id
    native = await chat.broker.request(chat.runs["run"], WebQuery(browser.call_id, browser.query))
    provider = await chat.broker.request(chat.runs["run"], WebQuery("skaz_web_search", browser.query,
                                                                   searcher="codex"))
    assert "browser" not in web_search_part(native).model_dump()
    assert web_search_part(native).call_id == browser.call_id
    assert "browser" not in web_search_part(provider).model_dump()
    assert web_search_part(provider).searcher == "codex"


@pytest.mark.parametrize("action", ["deny", "cancel", "restrict", "end"])
async def test_no_search_after_denial_or_stale_approval(chat: BrowserChat, action: str) -> None:
    task = asyncio.create_task(chat.policy.search(CONTEXT, DDG, "moon", chat.execute))
    await asyncio.wait_for(chat.asked.wait(), 3)
    card = chat.records[0]
    assert card.query == "[duckduckgo.com] moon" and not chat.terms
    if action == "deny":
        await chat.broker.decide(card.id, "deny")
        assert (await task)["status"] == "denied"
    elif action == "cancel":
        await chat.broker.cancel_run("run")
        assert (await task)["status"] == "cancelled"
    else:
        if action == "restrict":
            chat.rules.set_global(WebRules(never=("duckduckgo.com",)))
        else:
            chat.runs.clear()
        await chat.broker.decide(card.id, "allow")
        with pytest.raises(ToolInputError):
            await task
        assert chat.broker.get(card.id).execution == "error"
    assert not chat.terms and not chat.broker.store.pending()


async def test_invalid_queries_and_sites_never_reach_the_card(chat: BrowserChat) -> None:
    chat.grant()
    for site in (PAGE, "http://docs.python.org", DDG + "?q=hidden", "https://other.org", DOCS + ":8443"):
        with pytest.raises(ToolInputError):
            await chat.policy.search(CONTEXT, site, "valid", chat.execute)
    for query in ("", "term\nmore", "https://other.org", "a" * 401, "text\u200bhidden"):
        with pytest.raises(ToolInputError):
            await chat.policy.search(CONTEXT, DOCS, query, chat.execute)
    with pytest.raises(ToolInputError):
        await chat.policy.search(None, DDG, "valid", chat.execute)
    assert not chat.records and not chat.terms


async def test_general_search_checks_provider_results_and_new_rules(chat: BrowserChat) -> None:
    chat.grant()
    chat.rules.set_global(WebRules(only_on=True, only=("nasa.gov",)))
    result = await chat.policy.search(CONTEXT, DDG, "moon", chat.execute)
    assert chat.terms == ["site:nasa.gov moon"]
    assert [link["url"] for link in result["links"]] == [OTHER]
    chat.rules.set_global(WebRules(only_on=True, only=("nasa.gov",),
                                   never=("blocked.nasa.gov",)))
    chat.links.append(WebLink("blocked", "https://blocked.nasa.gov"))
    result = await chat.policy.search(CONTEXT, DDG, "moon", chat.execute)
    assert [link["url"] for link in result["links"]] == [OTHER]
    assert result["hidden_by_rules"] == 2
    assert chat.records[-1].links == (WebLink("Moon", OTHER),)
    assert dict(chat.records[-1].hidden) == {"docs.python.org": 1, "blocked.nasa.gov": 1}
    chat.rules.set_global(WebRules(never=("nasa.gov",)))
    with pytest.raises(ToolInputError):
        await chat.policy.approved(CONTEXT, OTHER)


async def test_approved_query_is_scoped_and_excludes_blocked_siblings(chat: BrowserChat) -> None:
    chat.rules.set_global(WebRules(only_on=True, only=("nasa.gov", "arxiv.org", "example.org"),
                                   never=("example.org", "private.nasa.gov")))
    chat.links.extend([WebLink("spoof", "https://badnasa.gov/"),
                       WebLink("blocked", "https://private.nasa.gov/page"),
                       WebLink("child", "https://science.nasa.gov/moon"),
                       WebLink("paper", "https://arxiv.org/abs/1")])
    task = asyncio.create_task(chat.policy.search(CONTEXT, DDG, "moon", chat.execute))
    await asyncio.wait_for(chat.asked.wait(), 3)
    card = chat.records[0]
    expected = "(site:nasa.gov OR site:arxiv.org) moon"
    assert card.query == f"[duckduckgo.com] {expected}" and not chat.terms
    await chat.broker.decide(card.id, "allow")
    result = await task
    assert chat.terms == [expected]
    assert [link["url"] for link in result["links"]] == [
        OTHER, "https://science.nasa.gov/moon", "https://arxiv.org/abs/1"]
    assert result["hidden_by_rules"] == 3


async def test_new_only_list_before_approval_cannot_send_an_old_query(chat: BrowserChat) -> None:
    task = asyncio.create_task(chat.policy.search(CONTEXT, DDG, "moon", chat.execute))
    await asyncio.wait_for(chat.asked.wait(), 3)
    chat.rules.set_chat("chat", ChatRules(web=WebRules(only_on=True, only=("nasa.gov",))))
    await chat.broker.decide(chat.records[0].id, "allow")
    with pytest.raises(ToolInputError, match="rules changed"):
        await task
    assert not chat.terms


async def test_rejected_search_has_a_card_without_network_traffic(chat: BrowserChat) -> None:
    chat.grant()
    chat.rules.set_global(WebRules(only_on=True, only=("nasa.gov",)))
    for site, query in ((DOCS, "moon"), (DDG, "site:outside.org moon")):
        assert (await chat.policy.search(CONTEXT, site, query, chat.execute))["status"] == "denied"
        assert chat.records[-1].auto and chat.records[-1].browser
    chat.rules.set_global(WebRules(only_on=True, only=("python.org",), never=("duckduckgo.com",)))
    assert (await chat.policy.search(CONTEXT, DDG, "moon", chat.execute))["status"] == "denied"
    assert not chat.terms
    assert (await chat.policy.search(CONTEXT, DOCS, "asyncio", chat.execute))["links"]
    assert chat.terms == ["asyncio"]


async def test_one_shot_cannot_be_spent_by_two_parallel_searches(chat: BrowserChat) -> None:
    chat.grant()
    chat.rules.set_global(WebRules(only_on=True, only=("nasa.gov",)))
    chat.rules.set_chat("chat", ChatRules(everywhere_once=True))
    results = await asyncio.gather(*(chat.policy.search(CONTEXT, DDG, "moon", chat.execute)
                                     for _ in range(4)))
    assert chat.terms.count("moon") == 1 and chat.terms.count("site:nasa.gov moon") == 3
    assert sorted(len(result["links"]) for result in results) == [1, 1, 1, 2]


async def test_one_shot_applies_only_to_approved_search_and_respects_never(chat: BrowserChat) -> None:
    chat.grant()
    chat.rules.set_global(WebRules(only_on=True, only=("arxiv.org",), never=("nasa.gov",)))
    chat.rules.set_chat("chat", ChatRules(everywhere_once=True))
    result = await chat.policy.search(CONTEXT, DDG, "asyncio", chat.execute)
    assert [link["url"] for link in result["links"]] == [PAGE]
    assert not chat.rules.chat("chat").everywhere_once
    assert (await chat.policy.approved(CONTEXT, PAGE)).id == chat.records[-1].id
    assert not (await chat.policy.search(CONTEXT, DDG, "moon", chat.execute))["links"]
    assert chat.terms == ["asyncio", "site:arxiv.org moon"]


async def test_navigation_requires_exact_root_same_chat_same_https_origin(chat: BrowserChat) -> None:
    chat.grant()
    unsafe = ["http://docs.python.org", "https://docs.python.org:8443", "https://a@docs.python.org",
              "https://[::1]", "https://127.0.0.1", "https://office.local", "https://localhost",
              "https://docs.python.org%2Fother.net", "data:text/plain,hello"]
    chat.links += [WebLink("unsafe", url) for url in unsafe]
    result = await chat.policy.search(CONTEXT, DDG, "asyncio", chat.execute)
    assert [link["url"] for link in result["links"]] == [PAGE, OTHER]
    later = ToolContext("later", "codex")
    record = await chat.policy.approved(later, PAGE)
    await chat.policy.guard(later, record, PAGE, DOCS + ":443/3/library/")
    for target in [*unsafe, OTHER, "https://python.org", "https://sub.docs.python.org"]:
        with pytest.raises(ToolInputError):
            await chat.policy.guard(later, record, PAGE, target)
    with pytest.raises(ToolInputError):
        await chat.policy.approved(later, DOCS)
    with pytest.raises(ToolInputError):
        await chat.policy.guard(later, record, DOCS, PAGE)
    with pytest.raises(ToolInputError):
        await chat.policy.approved(ToolContext("other", "codex"), PAGE)
    with pytest.raises(ToolInputError):
        await chat.policy.guard(ToolContext("other", "codex"), record, PAGE, PAGE)
    chat.runs.clear()
    with pytest.raises(ToolInputError):
        await chat.policy.guard(later, record, PAGE, PAGE)


async def test_changes_during_load_cannot_broaden_or_ignore_rules(chat: BrowserChat) -> None:
    chat.grant()
    chat.rules.set_global(WebRules(never=("nasa.gov",)))

    async def execute(terms: str) -> list[WebLink]:
        chat.rules.set_global(WebRules(never=("python.org",)))
        return await chat.execute(terms)

    result = await chat.policy.search(CONTEXT, DDG, "asyncio", execute)
    assert not result["links"] and result["hidden_by_rules"] == 2
    assert not chat.records[-1].links


async def test_executor_error_finishes_without_saving_details(chat: BrowserChat) -> None:
    chat.grant()

    async def fail(terms: str) -> list[WebLink]:
        raise TimeoutError("private upstream details")

    with pytest.raises(TimeoutError):
        await chat.policy.search(CONTEXT, DOCS, "asyncio", fail)
    saved = chat.broker.get(chat.records[-1].id)
    assert saved.execution == "error" and "private" not in str(saved.execution_error)
    assert not saved.links and not chat.broker.store.unfinished("run")
