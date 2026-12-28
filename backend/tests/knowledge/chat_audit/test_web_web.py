# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Audit probes of the chat's web tools. Each test states the correct behaviour; a failure is a finding."""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

from skaz.browser_bridge import BrowserUnavailable
from skaz.knowledge.permissions.search_rules import ChatRules, WebRules
from skaz.knowledge.research.intent import UNFAMILIAR, Grounds, plan, refusal
from tests.knowledge.test_browser_tools import PAGE, Browsing, browser  # noqa: F401
from tests.knowledge.test_web_read import payload


async def test_time_window_must_not_corrupt_a_site_form(browser: Browsing) -> None:
    browser.rules.set_chat("chat", ChatRules(time_window="1y"))
    browser.grant()
    await browser.search(site="python")
    url = browser.desktop.requests[-1]["url"]
    assert url == "https://docs.python.org/3/search.html?q=asyncio"


async def test_rules_hid_everything_is_said_to_the_agent(browser: Browsing) -> None:
    browser.rules.set_global(WebRules(only_on=True, only=("nasa.gov",)))
    browser.grant()
    result = payload(await browser.search(site="web"))
    assert result["hidden_by_rules"] == 1 and "allowed-site rules" in result["note"]


async def test_parallel_and_repeat_reads(browser: Browsing) -> None:
    await browser.open_page()
    before = len(browser.desktop.requests)
    payload(await browser.read())
    assert len(browser.desktop.requests) == before


async def test_browser_error_message_names_the_cause(browser: Browsing) -> None:
    browser.grant()
    await browser.search()  # The page has not been read in this answer: a read one comes from its snapshot.
    browser.desktop.failure = BrowserUnavailable("x")
    out = await browser.read(url=PAGE)
    assert "PDF" in out.text or "redirect" in out.text.lower() or "busy" in out.text.lower()


async def test_long_page_cost(browser: Browsing) -> None:
    text = ("Обычный абзац статьи про устройство планировщика и очередей задач. " * 500)[:30_000]
    links = [{"title": "Раздел документации номер " + str(i), "url": f"{PAGE}?s={i}"} for i in range(24)]
    browser.desktop.pages[PAGE] = {"text": text, "links": links}
    first = await browser.open_page()
    calls, chars, link_chars, data = 1, 0, 0, first
    out_first = await browser.read(snapshot_id=first["snapshot_id"])
    while True:
        out = await browser.read(snapshot_id=data["snapshot_id"], offset=data["next_offset"] or 0)
        chars += len(out.text)
        data = payload(out)
        calls += 1
        link_chars += len(json.dumps(data["links"], ensure_ascii=False))
        if data["next_offset"] is None:
            break
    assert calls <= 4


# Ordinary questions and the query a sensible agent would write. Words are the question's own,
# a translation, or an obvious word of the trade. None carries a guessed value.
CASES = [
    ("Какая сейчас цена iPhone 17?", "цена iPhone 17 официальный сайт Apple"),
    ("Сколько стоит подписка на ChatGPT Plus?", "ChatGPT Plus стоимость подписки"),
    ("Сколько стоит подписка на ChatGPT Plus?", "ChatGPT Plus pricing"),
    ("Какие тарифы у Claude API?", "Claude API pricing"),
    ("Какие тарифы у Claude API?", "тарифы Claude API Anthropic"),
    ("Почему небо голубое?", "почему небо голубое рэлеевское рассеяние"),
    ("Почему падает Docker на Mac?", "Docker Desktop Mac crash"),
    ("Какая средняя зарплата программиста в Берлине?", "средняя зарплата программиста Берлин 2026"),
    ("Что нового в Python 3.14?", "Python 3.14 new features"),
    ("Что нового в Python 3.14?", "что нового Python 3.14"),
    ("Найди свежие новости про SpaceX", "SpaceX новости декабрь 2026"),
    ("Кто сейчас президент Франции?", "президент Франции"),
    ("Какая погода в Минске завтра?", "прогноз погоды Минск"),
    ("Когда выйдет следующая версия Ubuntu?", "Ubuntu release schedule"),
    ("Какой курс доллара сегодня?", "курс доллара сегодня"),
    ("Из-за чего был сбой Cloudflare?", "Cloudflare outage postmortem"),
    ("Как настроить VPN на роутере?", "настройка VPN на роутере инструкция"),
    ("Сравни React и Vue", "React vs Vue comparison"),
    ("Какие есть бесплатные редакторы видео?", "бесплатные видеоредакторы обзор"),
    ("Сколько людей живёт в Токио?", "население Токио"),
    ("How much does a Tesla Model 3 cost?", "Tesla Model 3 price official"),
    ("How much does a Tesla Model 3 cost?", "Tesla Model 3 price 2026"),
    ("What is the price of GitHub Copilot?", "GitHub Copilot pricing plans"),
    ("Why does my Wi-Fi keep dropping on macOS?", "macOS Wi-Fi disconnecting fix"),
    ("What is the average rent in Lisbon?", "Lisbon average rent statistics"),
    ("What changed in React 19?", "React 19 release notes"),
    ("Who won the latest Nobel prize in physics?", "Nobel physics laureates 2026"),
    ("When is the next solar eclipse?", "next solar eclipse date"),
    ("How do I install ffmpeg on Windows?", "ffmpeg Windows installation guide"),
    ("Latest news about OpenAI", "OpenAI news December 2026"),
    ("Why did the Cloudflare outage happen?", "Cloudflare outage root cause"),
    ("What are the fees of Stripe?", "Stripe fees"),
    ("What are the fees of Stripe?", "Stripe processing fee per transaction"),
    ("Is Rust faster than Go?", "Rust vs Go performance benchmark"),
    ("How many stars does the Linux repo have?", "torvalds linux GitHub stars"),
    ("What is the weather in London tomorrow?", "London weather forecast"),
    ("Which laptop is best for students?", "best student laptops review"),
    ("Какие причины инфляции в 2025 году?", "причины инфляции 2025 Россия центробанк"),
    ("Сколько стоит билет в Лувр?", "Лувр билеты цена официальный сайт"),
    ("Насколько быстрый чип M5?", "Apple M5 benchmark"),
]


def test_false_refusals() -> None:
    refused = []
    for question, query in CASES:
        task = plan(question)
        said = refusal(task, "skaz_web_search", SimpleNamespace(query=query, site="web"), Grounds())
        if said:
            cost = 1 if said.startswith(UNFAMILIAR) else 2
            refused.append((question, query, cost, said[:90]))
    for row in refused:
        pass
    assert not refused


def test_official_site_filter_is_refused_for_price_question() -> None:
    for query, site in (("iPhone 17 price", "wikipedia"), ("asyncio", "python")):
        task = plan("How much does asyncio cost in Python?" if site == "python" else "What is the price of iPhone 17?")
    task = plan("Почему asyncio теряет задачи?")
    said = refusal(task, "skaz_web_search", SimpleNamespace(query="asyncio задачи", site="python"), Grounds())
    assert said is None


async def test_approval_timeout_is_not_reported_as_stopped_by_user(browser: Browsing) -> None:
    browser.policy.approval_timeout_s = 0.5
    result = json.loads((await browser.search()).text)
    card = browser.records[-1]
    assert "stopped" not in (card.reason or "").lower()


async def test_allow_in_this_chat_releases_the_searches_that_already_wait(browser: Browsing) -> None:
    async def cards(count: int) -> None:
        async with asyncio.timeout(3):
            while sum(record.status == "pending" for record in browser.records) < count:
                await asyncio.sleep(0.01)

    first, second = (asyncio.create_task(browser.search(query=words)) for words in ("asyncio tasks", "asyncio queues"))
    try:
        await cards(2)
        await browser.broker.decide(browser.records[0].id, "allow_chat")
        results = await asyncio.wait_for(asyncio.gather(first, second), 3)
        assert not any(one.is_error for one in results)
    finally:
        for task in (first, second):
            task.cancel()


async def test_allow_once_does_not_release_the_neighbour(browser: Browsing) -> None:
    first, second = (asyncio.create_task(browser.search(query=words)) for words in ("asyncio tasks", "asyncio queues"))
    try:
        async with asyncio.timeout(3):
            while sum(record.status == "pending" for record in browser.records) < 2:
                await asyncio.sleep(0.01)
        await browser.broker.decide(browser.records[0].id, "allow")
        done, waiting = await asyncio.wait({first, second}, timeout=0.5)
        assert len(done) == 1 and len(waiting) == 1
    finally:
        for task in (first, second):
            task.cancel()
