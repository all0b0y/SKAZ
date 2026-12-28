"""Библиотека: чтение до конца, список папок, выбранная человеком папка, веб-поиск без ложных отказов."""
from __future__ import annotations

import re
from types import SimpleNamespace
from typing import Any

import pytest

from skaz.knowledge.agents.tools import ToolContext, ToolRegistry
from skaz.knowledge.markdown.page import Block, PageDocument, PageMeta
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.mcp.bb_models import AllSources, BbBind
from skaz.knowledge.mcp.bb_runtime import BbChatMcp
from skaz.knowledge.research.collect import Evidence, Passage
from skaz.knowledge.research.intent import Grounds, plan, refusal
from skaz.knowledge.research.tables import survey, verify
from tests.knowledge.test_tools import payload

from .test_library_defects import material
from .test_library_guard import activate, thread

AVERAGE = "Какова средняя стоимость часа в верхних 10% мастерских Витебска?"


def _web(question: str, query: str, site: str = "web") -> str | None:
    return refusal(plan(question), "skaz_web_search", SimpleNamespace(query=query, site=site), Grounds())


async def test_a_long_block_can_be_read_to_its_end(ready: Any) -> None:
    text = " ".join(f"слово{i}" for i in range(6000))
    ready.create_page(
        PageDocument(
            meta=PageMeta(skaz_id="pg-long", kind="note", title="Длинная", language="ru"),
            parts=[
                Block.create("c-long", "explanation", text),
                Block.create("c-next", "explanation", "Следующий абзац."),
            ],
        )
    )
    tools, got, where = ToolRegistry(ready), "", {}
    for _ in range(12):
        page = payload(await tools.call("skaz_read_page", {"page_id": "pg-long", **where}))
        got += " ".join(entry["text"] for entry in page["entries"]) + " "
        if not page["next_from_entry"]:
            break
        where = {"from_entry": page["next_from_entry"]}
    seen = [int(n) for n in re.findall(r"слово(\d+)\b", got)]
    assert set(seen) == set(range(6000)) and len(seen) <= 6012 and "Следующий абзац." in got


async def test_every_folder_is_listed_once(ready: Any) -> None:
    ids = [f"fld-probe{i:03d}" for i in range(250)]
    with ready.db.write() as db:
        db.executemany(
            "INSERT INTO folders(id,name,rel_path,created_at) VALUES(?,?,?,?)",
            [
                (key, f"Том {key} " + "архивная коллекция " * 4, f"Materials/{key}", "2026-12-18T00:00:00Z")
                for key in ids
            ],
        )
    tools, got, where = ToolRegistry(ready), [], {}
    for _ in range(10):
        page = payload(await tools.call("skaz_list_folders", where))
        got += [folder["id"] for folder in page["folders"]]
        if not page["has_more"]:
            break
        where = {"offset": page["next_offset"]}
    assert len(got) == len(set(got)) == len(ready.folders()) and set(ids) <= set(got)


async def test_the_average_is_still_counted_for_a_city_that_is_there() -> None:
    table = "код | тариф | валюта | город\nА | 10 | RUB | Казань\nБ | 50 | RUB | Казань\nВ | 90 | RUB | Омск"
    evidence = Evidence(passages=(Passage("mat-test", "⟦m:mat-test:seg-1⟧", table, "Тарифы"),))
    result = survey(plan("Какой средний тариф в Казани?"), evidence)
    assert result is not None and await verify(result) and result.value == "30"


@pytest.mark.parametrize(("words", "allowed"), [
    ("Почему задержалась отгрузка? Ищи в папке Полевые заметки", True),
    ("Почему задержалась отгрузка? Папка «полевые заметки».", True),
    ("Почему полевые условия задержали отгрузку, судя по заметкам?", False),
    ("Почему задержалась отгрузка?", False),
])
async def test_only_a_folder_the_user_named_narrows_the_search(ready: Any, words: str, allowed: bool) -> None:
    folder = ready.create_folder("Полевые заметки")
    ready.create_material(
        folder.id, "Отгрузка", "text", [FragmentInput(text="Отгрузка задержана из-за льда.")]
    )
    bb, chat = BbChatMcp(ready, port=8765), thread()
    bb.bindings.bind(BbBind(**chat.model_dump(), scope=AllSources(kind="all")))
    ctx: ToolContext = activate(bb, chat, "q", words)
    call = await bb.server.registry.call("skaz_search", {"query": "отгрузка", "folder": folder.id}, ctx)
    assert call.is_error is (not allowed), call.text


async def test_a_table_line_can_be_searched_as_it_is_written(ready: Any) -> None:
    line = "North Dock | 40 | USD"
    mid = material(ready, "Prices", "place | price | currency\n" + line)
    bb, chat = BbChatMcp(ready, port=8765), thread()
    bb.bindings.bind(BbBind(**chat.model_dump(), scope=AllSources(kind="all")))
    ctx = activate(bb, chat, "q", "What does the line “North Dock | 40 | USD” cost per hour?")
    tools = bb.server.registry
    found = payload(await tools.call("skaz_grep", {"pattern": line, "regex": False}, ctx))
    assert [hit["material_id"] for hit in found["fragments"]] == [mid]


@pytest.mark.parametrize(("question", "query", "site"), [
    ("Почему небо голубое?", "why is the sky blue Rayleigh scattering", "web"),
    ("Почему asyncio теряет задачи?", "asyncio create_task garbage collected", "python"),
    ("What is the price of iPhone 17?", "iPhone 17 price", "wikipedia"),
    ("Почему сердце бьётся ритмично?", "sinoatrial node pacemaker", "pubmed"),
])
def test_the_web_accepts_new_words_and_listed_sites(question: str, query: str, site: str) -> None:
    assert _web(question, query, site) is None


@pytest.mark.parametrize(
    ("question", "query", "site"),
    [
        ("What is the price of iPhone 17?", "iPhone 17 $999", "web"),
        ("Сколько стоит час ремонта?", "ремонт 250 рублей", "web"),
        (AVERAGE, "премиум мастерские Витебска", "web"),
        (AVERAGE, "про SQL", "web"),
        (AVERAGE, "стоимость", "pubmed"),
        ("Почему упал сервер?", "сервер site:example.com", "web"),
    ],
)
def test_the_web_still_refuses_a_guess_a_filter_and_another_subject(
    question: str, query: str, site: str
) -> None:
    assert _web(question, query, site)


def test_the_library_still_keeps_the_words_of_the_question() -> None:
    said = refusal(
        plan("Почему выросла задержка?"), "skaz_search", SimpleNamespace(query="кафка очередь"), Grounds()
    )
    assert said and "очередь" in said
