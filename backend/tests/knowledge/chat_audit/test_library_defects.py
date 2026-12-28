# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Regression expectations for the read-only snapshot. All records are invented."""
from __future__ import annotations

from collections import Counter
from types import SimpleNamespace

from skaz.knowledge.agents import library_navigation
from skaz.knowledge.agents.tools import ToolContext, ToolRegistry
from skaz.knowledge.markdown.page import Block, PageDocument, PageMeta
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.research.collect import Evidence, Passage, collect
from skaz.knowledge.research.intent import plan
from skaz.knowledge.research.tables import survey, verify
from tests.knowledge.test_tools import payload


def material(kb, title, *items, kind="text", **kwargs):
    fragments = [FragmentInput(text=item) if isinstance(item, str) else item for item in items]
    return kb.create_material(kb.folders()[0].id, title, kind, fragments, **kwargs).manifest.id


async def test_search_respects_number_in_a_keyword_query(ready):
    tools = ToolRegistry(ready)
    wanted = material(ready, "Журнал А", "Фарватер 25 разрешён.")
    other = material(ready, "Журнал Б", "Фарватер 250 перекрыт.")
    found = payload(await tools.call("skaz_search", {"query": "фарватер 25", "recover": False}))
    ids = [f["material_id"] for f in found["fragments"]]
    assert ids == [wanted], f"wanted={wanted} other={other} fragments={ids}"


async def test_search_folds_both_yo_in_one_word(ready):
    wanted = material(ready, "Лекция", "Трёхзвёздный маршрут открыли в июне.")
    tools = ToolRegistry(ready)
    direct = payload(await tools.call("skaz_search", {"query": "трёхзвёздный"}))
    assert any(f["material_id"] == wanted for f in direct["fragments"])
    folded = payload(await tools.call("skaz_search", {"query": "трехзвездный"}))
    assert any(f["material_id"] == wanted for f in folded["fragments"]), folded


async def test_search_finds_five_terms_split_across_adjacent_passages(ready):
    wanted = material(ready, "Протокол", "Мост, безопасность, ветер.", "Схема эвакуации.")
    tools = ToolRegistry(ready)
    result = payload(await tools.call("skaz_search", {"query": "мост безопасность ветер схема эвакуации"}))
    assert any(f["material_id"] == wanted and f.get("adjacent") for f in result["fragments"]), result


async def test_material_catalog_continues_after_insert_or_requests_restart(ready):
    older = material(ready, "Старый материал", "Раздел старого материала.")
    newer = material(ready, "Новый материал", "Раздел нового материала.")
    tools = ToolRegistry(ready)
    first = payload(await tools.call("skaz_list_materials", {"limit": 1}))
    assert first["materials"][0]["id"] == newer
    material(ready, "Добавлен при листании", "Раздел добавленного материала.")
    follow = await tools.call("skaz_list_materials", {"limit": 1, "offset": first["next_offset"]})
    assert (follow.is_error and "restart" in follow.text.casefold()) or (
        payload(follow)["materials"][0]["id"] == older
    ), f"first={first['materials'][0]['title']} follow={follow.text.splitlines()[2]}"


async def test_search_continues_after_removing_first_match_or_requests_restart(ready):
    mat = material(ready, "Записи экспедиции", *[f"Метеостанция {i}." for i in range(4)])
    tools = ToolRegistry(ready)
    args = {"query": "метеостанция", "limit": 1, "material_id": mat, "recover": False}
    original = []
    cursor = None
    for _ in range(4):
        page = payload(await tools.call("skaz_search", {**args, "cursor": cursor}))
        original.append(page["fragments"][0]["seg"])
        cursor = page["next_cursor"]
        if len(original) == 1:
            first_cursor = cursor
    assert len(set(original)) == 4 and cursor is None
    # The snapshot's delete trigger removes the old fragment from the FTS index as well.
    with ready.db.write() as db:
        db.execute("DELETE FROM fragments WHERE material_id=? AND seg=?", (mat, original[0]))
    result = await tools.call("skaz_search", {**args, "cursor": first_cursor})
    assert (result.is_error and "restart" in result.text.casefold()) or (
        payload(result)["fragments"][0]["seg"] == original[1]
    ), f"original={original} resumed={result.text.splitlines()[2]}"


async def test_slow_grep_does_not_repeat_drained_matches(ready, monkeypatch):
    material(ready, "Проход", *[f"Контрольная точка {i}." for i in range(4)])
    clock = iter([0, 0, 0])
    monkeypatch.setattr(library_navigation, "time", SimpleNamespace(monotonic=lambda: next(clock, 2.1)))
    tools = ToolRegistry(ready)
    args = {"pattern": "Контрольная точка", "limit": 5}
    first = payload(await tools.call("skaz_grep", args))
    assert len(first["fragments"]) == 4 and first["next_cursor"] and not first["timed_out"]
    second = payload(await tools.call("skaz_grep", {**args, "cursor": first["next_cursor"]}))
    sizes = Counter(f["seg"] for page in (first, second) for f in page["fragments"])
    assert sizes == Counter({i: 1 for i in range(1, 5)}), f"occurrences={dict(sorted(sizes.items()))}"


async def test_wiki_page_can_read_tail_of_an_oversize_single_block(ready):
    end = "Последняя строка про шлюз."
    page = PageDocument(meta=PageMeta(skaz_id="pg-long", kind="note", title="Длинная запись", language="ru"),
                        parts=[Block.create("c-long", "explanation", "длинный абзац " * 3000 + end)])
    ready.create_page(page)
    found = payload(await ToolRegistry(ready).call("skaz_read_page", {"page_id": "pg-long"}))
    entry, = found["entries"]
    assert end in entry["text"] or found["has_more"], (
        f"received={len(entry['text'])} chars; {entry.get('text_truncated')=}; "
        f"{found['has_more']=}; {found['next_from_entry']=}"
    )


async def test_recent_speech_keeps_newest_words_in_one_long_fragment(ready):
    last = "Последние слова о приливе."
    mid = material(ready, "Запись прилива", FragmentInput(text="середина записи " * 2200 + last,
                   start_ms=10, end_ms=50_000), kind="recording", status="recording")
    found = payload(await ToolRegistry(ready).call("skaz_recent_speech", {"material_id": mid, "minutes": 1}))
    row, = found["fragments"]
    assert last in row["text"], (
        f"received={len(row['text'])} chars; {found['has_more']=}; "
        f"omitted={found['omitted_older_fragments']}; end={row['text'][-35:]!r}"
    )


async def test_recent_speech_returns_first_words_when_timestamp_is_zero(ready):
    mid = material(ready, "Запись с начала", FragmentInput(text="Это первые слова.", start_ms=0),
                   kind="recording", status="recording")
    found = payload(await ToolRegistry(ready).call("skaz_recent_speech", {"material_id": mid, "minutes": 1}))
    assert [f["text"] for f in found["fragments"]] == ["Это первые слова."], found


async def test_research_status_can_verify_quote_from_nonzero_offset(ready):
    quote = "Причал будет закрыт до среды."
    before = "Вводный текст. " * 10
    mid = material(ready, "График причала", before + quote)
    tools = ToolRegistry(ready)
    ctx = ToolContext("library-sample")
    first = payload(await tools.call("skaz_get_fragment", {"material_id": mid, "seg": 1,
        "start_char": len(before), "topic": "Причал", "check_quote": quote}, ctx))
    assert first["quote_match"] == f"{mid}:seg-1"
    result = payload(await tools.call("skaz_research_status", {}, ctx))
    assert result["quote_matches"] == 1, f"immediate_match={first['quote_match']} status={result['topics']}"


def test_auto_excerpt_follows_a_folded_search_hit_in_middle_of_long_fragment(ready):
    before = "Вводное описание. " * 120
    fact = "Журавлёв утвердил переход утром в четверг."
    mid = material(ready, "Доклад", before + fact + " Заключительный текст." * 120)
    evidence = collect(ready, plan("Что решил Журавлев?"), None)
    assert any(p.source == mid and fact in p.text for p in evidence.passages)
    assert fact in evidence.note(), f"passage={len(evidence.passages[0].text)} chars; focus={evidence.passages[0].focus}; note={len(evidence.note())} chars"


async def test_verified_linear_percentile_preserves_the_fractional_rank():
    table = "код | тариф | валюта\nА | 10 | RUB\nБ | 110 | RUB"
    evidence = Evidence(passages=(Passage("mat-test", "⟦m:mat-test:seg-1⟧", table, "Тарифы"),))
    result = survey(plan("Какой 90,5-й процентиль с линейной интерполяцией?"), evidence)
    if result is not None and await verify(result):
        assert result.value == "100.5", f"verified={result.value} percentile={result.percentile} method={result.method}"


async def test_verified_average_does_not_silently_replace_missing_city():
    table = "код | тариф | валюта | город\nА | 10 | RUB | Казань\nБ | 50 | RUB | Казань"
    evidence = Evidence(passages=(Passage("mat-test", "⟦m:mat-test:seg-1⟧", table, "Тарифы"),))
    result = survey(plan("Какой средний тариф в Твери?"), evidence)
    checked = result is not None and await verify(result)
    assert result is None, f"verified={checked} value={result.value} conditions={result.conditions}"


async def test_folder_catalog_exposes_continuation_when_its_output_fills(ready):
    # Seed valid names and IDs into the derived SQLite index. The tool reads only that index.
    names = [f"Том {i:03d} " + "архивная коллекция " * 4 + "Записи" for i in range(250)]
    with ready.db.write() as db:
        db.executemany("INSERT INTO folders(id,name,rel_path,created_at) VALUES(?,?,?,?)",
                       [(f"fld-probe{i:03d}", name, f"Materials/{name}", "2026-12-18T00:00:00Z")
                        for i, name in enumerate(names)])
    tools = ToolRegistry(ready)
    found = payload(await tools.call("skaz_list_folders", {}))
    schema = tools.get("skaz_list_folders").input_schema["properties"]
    selected = [f for f in found["folders"] if f["id"].startswith("fld-probe")]
    assert len(selected) == len(names) or (
        found["has_more"] and ("cursor" in schema or "offset" in schema)
    ), f"{len(selected)}/{len(names)} user folders; has_more={found['has_more']}; accepted={list(schema)}"
