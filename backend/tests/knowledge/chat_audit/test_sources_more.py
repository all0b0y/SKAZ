"""Источники в ответе и в вопросе: чтение по просьбе, ссылки, Focus, веб. Аудит evidence, web."""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest

from skaz.knowledge.chats.model import CitePart, TextPart
from skaz.knowledge.chats.resolve import MaterialReader, quote_status
from skaz.knowledge.markdown.text import quote_in_fragment
from skaz.knowledge.mcp.bb_projection import project_answer
from skaz.knowledge.permissions.web_read import WebPageReader
from skaz.knowledge.sources.fetch import SafeFetcher
from skaz.knowledge.sources.fragments import to_fragments
from skaz.knowledge.sources.html import extract_page
from tests.knowledge.test_browser_tools import PAGE, Browsing, browser  # noqa: F401
from tests.knowledge.test_web_read import payload

from .test_evidence_evidence import client, fields, material, post  # noqa: F401


# -- context-18, evidence-5: полный текст требуется только по прямой просьбе --------------------
@pytest.mark.parametrize("question,status", [
    ("Посмотри только первый абзац. Полностью ли он отражает заголовок?", 200),
    ("Look only at the first paragraph. Does it state the entire goal?", 200),
    ("Чем полностью отличаются два подхода?", 200),
    ("Почему каждый фрагмент тут про энтропию?", 200),
    ("Прочитай целиком этот документ и перескажи", 409),
    ("Прочти документ полностью, без пропусков", 409),
    ("Read the entire document and summarise it", 409),
    ("Read every page of this file", 409),
    ("Проверь все строки таблицы", 409),
])
async def test_the_whole_text_is_required_only_when_asked(client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
                                                          question: str, status: int) -> None:
    mid = material(kb_app.state.runtime.kb, "Книга", [f"Абзац {i} " + "слово " * 60 for i in range(600)])
    f = fields()
    await post(client, "bind", {**f, "scope": {"kind": "all"}, "model": "x/y"})
    got = await post(client, "compose", {**f, "input": {
        "text": question, "mentions": [{"type": "material", "id": mid, "title": "Книга"}]}})
    assert got.status_code == status, got.text
    if status == 409:
        assert got.json()["detail"] == "BB_FULL_TEXT_REQUIRED"


# -- evidence-7: список и диапазон раскрываются ------------------------------------------------
@pytest.mark.parametrize("token,segs", [
    ("⟦m:{m}:1, m:{m}:2⟧", [1, 2]), ("⟦m:{m}:1; {m}:3⟧", [1, 3]), ("⟦m:{m}:1-3⟧", [1, 2, 3]),
    ("⟦m:{m}:seg-1,seg-2⟧", [1, 2]), ("⟦m:{m}:1–2⟧", [1, 2]), ("⟦m:{m}:2⟧", [2]),
])
def test_a_group_of_references_becomes_references(ready: Any, token: str, segs: list[int]) -> None:
    mid = material(ready, "Запись", ["Первый фрагмент.", "Второй фрагмент.", "Третий фрагмент."])
    parts = project_answer(MaterialReader(ready), None, "c1", "Вывод " + token.format(m=mid) + ".")
    assert [part.seg for part in parts if isinstance(part, CitePart)] == segs
    assert "".join(part.text for part in parts if isinstance(part, TextPart)) == "Вывод ."


def test_a_reference_that_cannot_be_read_does_not_vanish(ready: Any) -> None:
    mid = material(ready, "Запись", ["Первый фрагмент."])
    for token in (f"⟦m:{mid}:первый⟧", f"⟦m:{mid}⟧"):
        text = "".join(
            part.text
            for part in project_answer(MaterialReader(ready), None, "c1", f"Вывод {token}.")
            if isinstance(part, TextPart)
        )
        assert "Source unavailable" in text, token
        assert mid not in text


# -- evidence-8: типографика не считается расхождением, но слова остаются словами источника ------
def test_the_reader_gets_the_words_of_the_source(ready: Any) -> None:
    said = "Он назвал это «тепловой смертью» — ещё до 1900 года."
    mid = material(ready, "Лекция", [f"Начало. {said} Конец."])
    text = f'Вывод ⟦m:{mid}:1|назвал это "тепловой смертью" - еще до 1900 года⟧.'
    [cite] = [
        part for part in project_answer(MaterialReader(ready), None, "c1", text) if isinstance(part, CitePart)
    ]
    assert cite.quote_status == "matched" and cite.quote is not None
    assert cite.quote.strip(" .") == "назвал это «тепловой смертью» — ещё до 1900 года"


@pytest.mark.parametrize("source,quote", [
    ("Рост составил 15 процентов за год", "Рост составил 1-5 процентов за год"),
    ("Первая мысль важна. Лишнее. Вторая мысль тоже", "Первая мысль важна. Вторая мысль тоже"),
    ("Это не доказано никем и никогда", "Это доказано никем и никогда"),
    ("Мы видели все результаты опыта", "Мы видели не все результаты опыта"),
])
def test_other_words_are_still_a_mismatch(source: str, quote: str) -> None:
    assert quote_status(quote, source) == "mismatch"


def test_the_wiki_keeps_its_strict_check() -> None:
    assert not quote_in_fragment("Рост - это мера", "Рост — это мера")


# -- evidence-11: источник вне Focus ------------------------------------------------------------
class Only:
    def __init__(self, *ids: str) -> None:
        self.ids = ids

    def allows(self, item: str) -> bool:
        return item in self.ids


def test_a_source_outside_the_focus_is_told_from_an_invented_one(ready: Any) -> None:
    kept, away = (material(ready, name, ["Тайное слово источника здесь."]) for name in ("Внутри", "Снаружи"))
    text = f"А ⟦m:{kept}:1⟧ б ⟦m:{away}:1|Тайное слово источника⟧ в ⟦m:mat-invented:1⟧."
    parts = project_answer(MaterialReader(ready), Only(kept), "c1", text)  # type: ignore[arg-type]
    inside, outside = [part for part in parts if isinstance(part, CitePart)]
    assert inside.material_id == kept and inside.quote_status != "out_of_focus"
    assert outside.quote_status == "out_of_focus" and outside.quote is None
    assert "".join(part.text for part in parts if isinstance(part, TextPart)).count("Source unavailable") == 1
    back = [
        part for part in project_answer(MaterialReader(ready), None, "c1", text) if isinstance(part, CitePart)
    ]
    assert back[1].quote_status == "matched", "Focus вернули, а ссылка не вернулась"


async def test_nothing_about_the_source_outside_the_focus_reaches_the_window(
    client: Any, kb_app: Any,  # noqa: F811
) -> None:
    kb = kb_app.state.runtime.kb
    kept, away = (material(kb, name, ["Тайное слово источника здесь."]) for name in ("Внутри", "Снаружи"))
    f = fields()
    assert (await post(client, "bind", {**f, "scope": {"kind": "material", "material_id": kept}})).is_success
    got = await post(client, "project-answer-parts", {**f, "answers": [
        {"id": "a1", "text": f"Вывод ⟦m:{away}:1|Тайное слово источника⟧."}]})
    assert got.status_code == 200, got.text
    assert "Снаружи" not in got.text and "Тайное" not in got.text
    [cite] = [part["citation"] for part in got.json()["answers"][0]["parts"] if part["type"] == "cite"]
    assert (
        cite["available"] is False
        and cite["quote_status"] == "out_of_focus"
        and cite["material_title"] is None
    )


# -- web-6, web-14: текст страницы для чата ------------------------------------------------------
HTML = """<html><head><title>Plans</title></head><body><header>Sign up Log in Subscribe</header>
<div class="cookie-banner">We use cookies to improve. Accept all</div>
<aside>Most read: ten things you will not believe</aside>
<main><article><header><h1>Plans and prices</h1><p>Written by the pricing team today.</p></header>
<table><tr><th>Plan</th><th>Price</th></tr><tr><td>Starter</td><td>$10</td></tr>
<tr><td>Professional</td><td>$200 a month</td></tr></table>
<p>The real sentence of the article is here.</p></article></main>
<footer>Careers Privacy Terms Newsletter</footer></body></html>"""


async def html_read(session: Browsing, html: str) -> dict[str, Any]:
    async def resolve(_host: str) -> list[str]:
        return ["93.184.216.34"]

    async def respond(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, html=html)

    session.reader = WebPageReader(
        session.broker.store,
        session.rules,
        session.runs.get,
        fetcher=SafeFetcher(transport=httpx.MockTransport(respond), resolver=resolve),
    )
    session.browser.reader = session.reader
    session.grant()
    payload(await session.search())
    return payload(await session.read(mode="html"))


async def test_a_table_row_is_one_passage_of_the_chat(browser: Browsing) -> None:  # noqa: F811
    page = await html_read(browser, HTML)
    rows = [line for line in page["text"].split("\n") if "Professional" in line]
    assert len(rows) == 1 and "$200" in rows[0]
    assert any("Professional" in page["text"][ref["start"]:ref["end"]] for ref in page["passages"])


async def test_the_frame_of_the_site_stays_out_of_the_chat(browser: Browsing) -> None:  # noqa: F811
    text = (await html_read(browser, HTML))["text"]
    assert "The real sentence of the article is here." in text
    assert "Written by the pricing team today." in text, "шапка самой статьи — не шапка сайта"
    assert not any(word in text for word in ("Sign up", "cookies", "Most read", "Newsletter"))


async def test_a_page_made_only_of_side_blocks_is_still_read(browser: Browsing) -> None:  # noqa: F811
    page = await html_read(
        browser, "<html><body><footer><p>The office is open from nine to six.</p></footer></body></html>"
    )
    assert "The office is open from nine to six." in page["text"]


def test_add_to_wiki_keeps_the_whole_page() -> None:
    texts = [item.text for item in to_fragments(extract_page(HTML).paragraphs)]
    assert any("Careers" in text for text in texts) and any("Subscribe" in text for text in texts)


# -- web-10, web-11, web-12 ---------------------------------------------------------------------
@pytest.mark.parametrize("code,words", [
    ("redirect", ("redirect", "html")), ("busy", ("busy",)), ("not_text", ("PDF", "material")),
    ("empty", ("no readable text",)),
])
async def test_the_reason_of_the_browser_reaches_the_agent(browser: Browsing, code: str,  # noqa: F811
                                                           words: tuple[str, ...]) -> None:
    await browser.open_page()
    other = PAGE + "?other=1"
    browser.desktop.results = {"links": [{"title": "Other", "url": other}]}
    payload(await browser.search())
    browser.desktop.pages[other] = {"error": code}
    out = await browser.read(url=other)
    assert out.is_error and all(word.lower() in out.text.lower() for word in words), out.text
    assert "didn’t answer" not in out.text


async def test_links_come_with_the_first_part_only(browser: Browsing) -> None:  # noqa: F811
    browser.desktop.pages[PAGE] = {"text": "Sentence of the page. " * 900,
                                   "links": [{"title": "Reference", "url": PAGE + "?s=1"}]}
    first = await browser.open_page()
    assert first["links"] == [{"number": 1, "title": "Reference"}]
    assert len(first["text"]) > 7000
    second = payload(await browser.read(snapshot_id=first["snapshot_id"], offset=first["next_offset"]))
    assert not second.get("links")
    assert json.dumps(second).count("Reference") == 0


async def test_the_next_question_reads_the_page_again(browser: Browsing) -> None:  # noqa: F811
    first = await browser.open_page()
    again = payload(await browser.read())
    assert again["snapshot_id"] == first["snapshot_id"], "в том же ответе страница открыта второй раз"
    browser.runs["run"] = type(browser.runs["run"])("run", "chat", "next-message", "codex")
    browser.desktop.pages[PAGE] = {"text": "New text of the page."}
    assert payload(await browser.read())["text"] == "New text of the page."
