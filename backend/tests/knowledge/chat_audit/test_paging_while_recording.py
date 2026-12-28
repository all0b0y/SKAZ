"""Приёмка A5.0: листание не начинается сначала из-за перемен, которые к нему не относятся."""
from __future__ import annotations

from typing import Any

import pytest

from skaz.knowledge.agents.tools import ToolRegistry
from skaz.knowledge.markdown.page import Block, PageDocument, PageMeta
from skaz.knowledge.markdown.source import FragmentInput
from tests.knowledge.test_tools import payload

LONG = " ".join(f"слово{n}" for n in range(9000))


def recording(kb: Any) -> str:
    return str(
        kb.create_material(
            "fld-inbox",
            "Идёт лекция",
            "recording",
            [FragmentInput("Начало лекции.", start_ms=0, end_ms=900)],
            status="recording",
        ).manifest.id
    )


def speak(kb: Any, live: str, n: int) -> None:
    """Так приходит речь: новая строка каждые несколько секунд, пока агент читает другое."""
    kb.append_fragments(
        live, [FragmentInput(f"Новая реплика {n}.", start_ms=n * 1000, end_ms=n * 1000 + 900)]
    )


def page(kb: Any, ident: str, *texts: str, title: str = "") -> None:
    kb.create_page(
        PageDocument(
            meta=PageMeta(skaz_id=ident, kind="analysis", title=title or ident, language="ru"),
            parts=[Block.create(f"c-{n}", "explanation", text) for n, text in enumerate(texts)],
        )
    )


async def walk(
    kb: Any, live: str, name: str, args: dict[str, Any], given: str, back: str
) -> list[dict[str, Any]]:
    tools, parts = ToolRegistry(kb), []
    for n in range(1, 60):
        reply = await tools.call(name, args)
        assert not reply.is_error, f"страница {n}: {reply.text}"
        parts.append(payload(reply))
        if parts[-1].get(back) is None:
            return parts
        args = {**args, given: parts[-1][back]}
        speak(kb, live, n)
    raise AssertionError("листание не кончается")


async def test_a_long_page_is_read_to_the_end_during_a_recording(ready: Any) -> None:
    live = recording(ready)
    page(ready, "pg-long", LONG, "Последние слова страницы.")
    parts = await walk(ready, live, "skaz_read_page", {"page_id": "pg-long"}, "from_entry", "next_from_entry")
    assert len(parts) > 1
    text = "".join(row["text"] for part in parts for row in part["entries"])
    assert text.count("слово8999") == 1 and "Последние слова страницы." in text


@pytest.mark.parametrize("name,key,args", [
    ("skaz_list_materials", "materials", {"limit": 5}), ("skaz_wiki_index", "pages", {"limit": 5}),
])
async def test_lists_go_on_during_a_recording(ready: Any, name: str, key: str, args: dict[str, Any]) -> None:
    for n in range(17):
        ready.create_material("fld-inbox", f"Материал {n}", "text", [FragmentInput(f"Текст {n}.")])
        page(ready, f"pg-{n}", f"Страница {n}.", title=f"Страница {n:02}")
    live = recording(ready)
    whole = [row["id"] for row in payload(await ToolRegistry(ready).call(name, {"limit": 100}))[key]]
    parts = await walk(ready, live, name, args, "offset", "next_offset")
    assert len(parts) > 2 and [row["id"] for part in parts for row in part[key]] == whole


async def test_folders_go_on_during_a_recording(ready: Any) -> None:
    for n in range(260):
        ready.create_folder(f"Папка номер {n:03} " + "я" * 70)
    live = recording(ready)
    parts = await walk(ready, live, "skaz_list_folders", {}, "offset", "next_offset")
    names = [row["name"] for part in parts for row in part["folders"]]
    assert len(parts) > 1 and len(names) == len(set(names)) >= 260


@pytest.mark.parametrize(
    "name,args",
    [
        ("skaz_search", {"query": "маяк", "limit": 4}),
        ("skaz_search", {"query": "маяк", "limit": 4, "format": "titles"}),
        ("skaz_grep", {"pattern": "маяк", "limit": 4}),
    ],
)
async def test_a_search_goes_on_when_unrelated_words_are_said(
    ready: Any, name: str, args: dict[str, Any]
) -> None:
    ids = {
        ready.create_material(
            "fld-inbox", f"Отчёт {n}", "text", [FragmentInput(f"Отчёт {n}: маяк виден.")]
        ).manifest.id
        for n in range(15)
    }
    live = recording(ready)
    parts = await walk(ready, live, name, args, "cursor", "next_cursor")
    seen = [
        row.get("material_id") or row["id"]
        for part in parts
        for row in part["fragments"] or part["materials"]
    ]
    assert len(parts) > 1 and set(seen) == ids


async def test_a_changed_page_still_says_restart(ready: Any) -> None:
    page(ready, "pg-long", LONG)
    tools = ToolRegistry(ready)
    first = payload(await tools.call("skaz_read_page", {"page_id": "pg-long"}))
    with ready.db.write() as connection:
        connection.execute(
            "UPDATE blocks SET text='Другой текст. ' || text, hash='new' WHERE page_id='pg-long'"
        )
    reply = await tools.call("skaz_read_page", {"page_id": "pg-long", "from_entry": first["next_from_entry"]})
    assert reply.is_error and "restart" in reply.text.casefold()
