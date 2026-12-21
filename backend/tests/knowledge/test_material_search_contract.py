"""A passage remains addressable after truncation and a title is never quoted as a source."""
from __future__ import annotations

from typing import Any

import pytest

from skaz.knowledge.agents.tools import ToolContext, ToolRegistry
from skaz.knowledge.api.paper_search import _search as palette
from skaz.knowledge.markdown.source import FragmentInput, Origin
from skaz.knowledge.permissions.source_scope import Narrowing, SourceScope
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources.material_search import counts

from .test_agent_search_pages import collect
from .test_tools import payload


@pytest.mark.parametrize("name,limit", [("skaz_read_material", 24_000), ("skaz_get_fragment", 32_000)])
@pytest.mark.parametrize("value", ['Зима "чтение" 👀' * 4500, '"\\\t' * 16000], ids=["emoji","escapes"])
async def test_long_segment_cursor_is_lossless_and_bound_to_text_and_selection(
    ready: KnowledgeService, name: str, limit: int, value: str,
) -> None:
    tools = ToolRegistry(ready)
    source = ready.create_material(ready.folders()[0].id, "Запись", "audio", [
        FragmentInput(text=value, start_ms=15_000, end_ms=30_000),
        FragmentInput(text="Завершение", start_ms=60_000, end_ms=61_000),
    ])
    mid = source.manifest.id
    original = source.fragments[0].text
    args: dict[str, Any] = {"material_id": mid, **({"seg": 1} if name == "skaz_get_fragment"
                                                    else {"around_ms": 16_000, "window_ms": 4000})}
    result = ""
    first = ""
    for _ in range(20):
        raw = await tools.call(name, args)
        assert len(raw.text.encode()) <= limit
        obj = payload(raw)
        part = obj["fragment"] if "fragment" in obj else obj["fragments"][0]
        assert part["ref"] == f"{mid}:seg-1"
        assert part["start_char"] == len(result) and part["end_char"] > len(result)
        result += part["text"][:part["end_char"] - part["start_char"]]
        if not obj["has_more"]:
            break
        first = first or obj["next_cursor"]
        args["cursor"] = obj["next_cursor"]
    assert first and result == original and obj["has_more"] is False
    assert (await tools.call(name, {**args, "cursor": first + "1"})).is_error
    condition = {"seg": 2} if name == "skaz_get_fragment" else {"window_ms": 5000}
    assert (await tools.call(name, {**args, **condition})).is_error

    async def narrow(tool: str, _args: Any, _context: ToolContext | None) -> tuple[None, Narrowing]:
        return None, Narrowing(tool, SourceScope(frozenset({mid}), frozenset()))

    tools.scope = narrow
    assert (await tools.call(name, args)).is_error
    tools.scope = None
    with ready.db.write() as conn:
        conn.execute("UPDATE fragments SET text=? WHERE material_id=? AND seg=1", (value+"!", mid))
    assert (await tools.call(name, args)).is_error


async def test_exact_identifier_overrides_rank_in_titles_and_text(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)
    for suffix in ("", "0", "001", "-2", "я"):
        item = ready.create_material(ready.folders()[0].id, "Код АР-007" + suffix, "text",
                                     [FragmentInput(text="АР-007" + suffix)])
        if not suffix:
            wanted = item.manifest.id
    for key in ("ар-007", "АР-007"):
        results = payload(await tools.call("skaz_search", {"query": key, "limit": 1}))
        assert results["materials"][0]["id"] == results["fragments"][0]["material_id"] == wanted
        assert not results["has_more"]
        assert [r['id'] for r in palette(ready, key, 12)["materials"]] == [wanted]
        assert counts(ready.db, key, material_titles=set()).materials == 1
    for key in ("AP-007", "АР-7", "АР-00"):
        assert not palette(ready, key, 12)["materials"]
    assert len(palette(ready, "АР-00*", 12)["materials"]) == 5


async def test_two_sources_even_when_one_contains_both_terms(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)
    split = ready.create_material(ready.folders()[0].id, "План", "audio", [
        FragmentInput(text="Контора", start_ms=12000, end_ms=40000),
        FragmentInput(text="На третьем этаже", start_ms=43000, end_ms=66000),
    ]).manifest.id
    other = ready.create_material(ready.folders()[0].id, "Другой", "text",
                                  [FragmentInput(text="Контора на третьем этаже")]).manifest.id
    pages = await collect(tools, query="Контора этаже", limit=1)
    rows = [x for page in pages for x in page["fragments"]]
    assert [x["material_id"] for x in rows] == [other, split]
    neighbour = rows[1]["adjacent"]
    assert neighbour["ref"] == f"{split}:seg-2" and "этаже" in neighbour["snippet"]
    assert neighbour["time"] == "00:43"


async def test_rounds_stable_across_continuations(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)
    for index, count in enumerate((100, 10, 10)):
        ready.create_material(ready.folders()[0].id, f"Источники {index}", "text",
                              [FragmentInput(text=f"Инвентаризация {i}") for i in range(count)])
    for limit in (2, 20):
        pages = await collect(tools, query="инвентаризация", limit=limit)
        refs = [f["ref"] for p in pages for f in p["fragments"]]
        assert len(set(refs)) == len(refs) == 120
        for start in range(0, 30, 3):
            assert len({ref.partition(":")[0] for ref in refs[start:start + 3]}) == 3


async def test_metadata_search_is_scoped_and_separate_from_citations(ready: KnowledgeService) -> None:
    origin = Origin.model_validate({"type": "file", "file_name": "catalog_390.docx", "author": "Юлия Зорина",
                                    "url": "https://example.invalid/point/390"})
    record = ready.create_material(ready.folders()[0].id, "Проект", "pdf",
                                   [FragmentInput(text="Бета", page=1)], origin=origin)
    mid = record.manifest.id
    tools = ToolRegistry(ready)
    for q, field in (("юлия зорина", "author"), ("catalog_390.docx", "file_name"),
                     ("example.invalid/point/390", "url"), ("pdf", "kind")):
        response = payload(await tools.call("skaz_search", {"query": q}))
        assert not response["fragments"]
        assert response["materials"][0]["id"] == mid and response["materials"][0]["matched_field"] == field
        assert palette(ready, q, 12)["materials"][0]["matched_field"] == field
        blocked = payload(await tools.call("skaz_search", {"query": q, "exclude_material_ids": [mid]}))
        assert not blocked["materials"]


async def test_page_continuation_keeps_page_boundary(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)
    record = ready.create_material(ready.folders()[0].id, "Лист", "pdf", [
        FragmentInput(text="Чужой слайд", page=1),
        FragmentInput(text="Введение. " + "Основное. " * 3000, page=2),
        FragmentInput(text="Приложение", page=3),
    ])
    req = {"material_id": record.manifest.id, "page": 2, "from_seg": 2, "start_char": 10}
    first = payload(await tools.call("skaz_read_material", req))
    assert first["fragments"][0]["text"].startswith("Основное")
    assert first["fragments"][0]["start_char"] == 10
    while first["has_more"]:
        first = payload(await tools.call("skaz_read_material", {**req, "cursor": first["next_cursor"]}))
        assert [r["page"] for r in first["fragments"]] == [2]
    invalid = await tools.call("skaz_read_material", {**req, "page": 3})
    assert invalid.is_error


async def test_lexical_recovery_never_weakens_negative_or_code(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)
    record = ready.create_material(ready.folders()[0].id, "Информатика", "text", [
        FragmentInput(text="Суммарная стоимость заказа."),
        FragmentInput(text="График обработки результатов."),
        FragmentInput(text="Проверка согласования."),
    ])
    mid = record.manifest.id
    for query in ("цена заказа", "график обработкки", "согласовнания"):
        exact = payload(await tools.call("skaz_search", {"query": query, "recover": False}))
        assert not exact["fragments"]
        response = payload(await tools.call("skaz_search", {"query": query}))
        assert response["fragments"][0]["material_id"] == mid
        assert response["fragments"][0]["match_method"] in ("spelling", "equivalent")
        blocked = payload(await tools.call("skaz_search", {"query": query, "exclude_material_ids": [mid]}))
        assert not blocked["fragments"]
    for query in ("цена гаража", "цена без заказа", "согласовнания-001"):
        assert not payload(await tools.call("skaz_search", {"query": query}))["fragments"]


@pytest.mark.parametrize("title_only", [True, False])
async def test_both_name_forms_recover_both_versions(ready: KnowledgeService, title_only: bool) -> None:
    tools = ToolRegistry(ready)
    names = ("Седой бакен", "Седого бакена")
    expected = set()
    for i, name in enumerate((*names, "Седло бакена", "Седой вагон")):
        item = ready.create_material(ready.folders()[0].id, name if title_only else f"Архив {i}", "text",
                                     [FragmentInput(text="Рейс" if title_only else name)])
        if i < 2:
            expected.add(item.manifest.id)
    for query in names:
        pages = await collect(tools, query=query, format="titles", limit=1)
        returned = [r["id"] for p in pages for r in p["materials"]]
        assert len(returned) == 2 and set(returned) == expected


async def test_short_noun_at_segment_boundary(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)
    record = ready.create_material(ready.folders()[0].id, "План", "pdf", [
        FragmentInput(text="Установят два фонтана на площади.", page=3),
        FragmentInput(text="Открытие отложили на июнь.", page=4),
    ])
    result = payload(await tools.call("skaz_search", {"query": "фонтаны на площади в июне"}))
    row, = result["fragments"]
    assert row["material_id"] == record.manifest.id
    assert row["page"] == 3 and row["adjacent"]["page"] == 4


async def test_year_interval_and_month_are_searchable(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)
    with_year, with_month = [
        ready.create_material(ready.folders()[0].id, name, "text",
                              [FragmentInput(text="Введение")]).manifest.id
        for name in ("Архив", "Новое")
    ]
    with ready.db.write() as conn:
        conn.executemany(
            "INSERT OR REPLACE INTO material_publications "
            "(material_id,year,year_end,month,precision,origin,updated_at) VALUES(?,?,?,?,?,'user',?)",
            [(with_year, 2018, 2021, None, "year", "2024-01-01"),
             (with_month, 2024, None, 3, "month", "2024-01-02")],
        )
    for query, expected in (("2017", []), ("2020", [with_year]), ("2021", [with_year]), ("2022", []),
                            ("2024-03", [with_month]), ("2024-04", []), ("2024-03-01", [])):
        result = payload(await tools.call("skaz_search", {"query": query}))
        assert [r["id"] for r in result["materials"]] == expected
        assert [r["id"] for r in palette(ready, query, 12)["materials"]] == expected


async def test_paged_audio_window_continues_from_first_unreturned_timestamp(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)
    record = ready.create_material(ready.folders()[0].id, "Таймлайн", "audio", [
        FragmentInput(text=str(i), start_ms=i // 2 * 1000, end_ms=i // 2 * 1000 + 500)
        for i in range(210)
    ])
    req: dict[str, Any] = {"material_id": record.manifest.id, "around_ms": 60_000, "window_ms": 120_000}
    indices: list[int] = []
    for _ in range(5):
        result = payload(await tools.call("skaz_read_material", req))
        assert 0 < len(result["fragments"]) <= 128
        indices.extend(f["seg"] for f in result["fragments"])
        if not result["has_more"]:
            break
        req["cursor"] = result["next_cursor"]
    assert indices == list(range(1, 211))


async def test_recovery_cursor_rejects_new_direct_match(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)
    folder = ready.folders()[0].id
    ready.create_material(folder, "Финансы", "text", [
        FragmentInput(text="Стоимость поездки туда."), FragmentInput(text="Стоимость поездки обратно.")])
    req = {"query": "цена поездки", "limit": 1}
    result = payload(await tools.call("skaz_search", req))
    next_req = {**req, "cursor": result["next_cursor"]}
    assert payload(await tools.call("skaz_search", next_req))["fragments"][0]["match_method"] == "equivalent"
    ready.create_material(folder, "Тариф", "text", [
        FragmentInput(text="Цена поездки указана здесь."), FragmentInput(text="Цена поездки обновлена.")])
    retry = await tools.call("skaz_search", next_req)
    assert retry.is_error and "cursor" in retry.text


async def test_reordered_terms_still_have_both_coordinates(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)
    ready.create_material(ready.folders()[0].id, "Бюллетень", "text", [
        FragmentInput(text="Переезд отдела."), FragmentInput(text="Утверждён график.")])
    result = payload(await tools.call("skaz_search", {"query": "переезд график отдела"}))
    row, = result["fragments"]
    assert row["seg"] == 1 and row["adjacent"]["seg"] == 2


async def test_standalone_number_is_an_exact_value(ready: KnowledgeService) -> None:
    tools = ToolRegistry(ready)
    for value in ("001", "0010", "001а", "1"):
        ready.create_material(ready.folders()[0].id, f"Код {value}", "text",
                              [FragmentInput(text=f"Номер {value}.")])
    result = payload(await tools.call("skaz_search", {"query": "001"}))
    assert [m["title"] for m in result["materials"]] == ["Код 001"]
    assert [f["snippet"] for f in result["fragments"]] == ["Номер **001**."]
