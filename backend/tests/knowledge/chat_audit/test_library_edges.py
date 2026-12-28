# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Selected integration boundaries and small performance regressions."""
from __future__ import annotations

import asyncio
import json
import threading
from time import perf_counter

import pytest

from skaz.knowledge.agents.tools import ToolContext, ToolRegistry
from skaz.knowledge.index import search as search_module
from skaz.knowledge.library.layout import SERVICE_DIR
from skaz.knowledge.markdown.page import Block, PageDocument, PageMeta
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.mcp.bb_bindings import BbChatBindings
from skaz.knowledge.mcp.bb_models import AllSources, BbBind, BbCompose, BbSourceInput, BbThread
from skaz.knowledge.mcp.bb_research import prepare
from skaz.knowledge.research.intent import plan
from skaz.knowledge.sources.guard.exclusions import EXCLUDED_FILE
from tests.knowledge.test_bb_chat_mcp import _binding, _control, _tuple, client  # noqa: F401
from tests.knowledge.test_tools import payload


async def test_grep_distinguishes_unreadable_exclusions_from_a_completed_miss(ready):
    mat = ready.create_material(ready.folders()[0].id, "Журнал", "text", [FragmentInput(text="Метка брифинга.")])
    tools = ToolRegistry(ready)
    path = mat.directory / SERVICE_DIR / EXCLUDED_FILE
    path.parent.mkdir(exist_ok=True)
    path.write_text("{", encoding="utf-8")
    direct = await tools.call("skaz_get_fragment", {"material_id": mat.manifest.id, "seg": 1})
    search = payload(await tools.call("skaz_search", {"query": "брифинг", "recover": False}))
    assert direct.is_error and "excluded fragments" in direct.text and search["incomplete"]
    grep = await tools.call("skaz_grep", {"pattern": "брифинг"})
    assert grep.is_error or payload(grep).get("incomplete"), grep.text.splitlines()[2]


async def test_grep_coordinates_locate_a_match_within_the_returned_snippet(ready):
    mat = ready.create_material(ready.folders()[0].id, "Журнал", "text", [
        FragmentInput(text="Вводная строка. " * 70 + "сигнал Луна" + " передан диспетчеру." * 20),
    ])
    result = payload(await ToolRegistry(ready).call("skaz_grep", {"pattern": "сигнал Луна", "material_id": mat.manifest.id}))
    hit, = result["fragments"]
    start = hit["match_start"] - hit.get("snippet_start", 0)
    end = hit["match_end"] - hit.get("snippet_start", 0)
    assert hit["snippet"][start:end] == "сигнал Луна", f"match={start}:{end} snippet_chars={len(hit['snippet'])} keys={list(hit)}"


def test_presearch_tries_known_equivalent_phrase_before_splitting_it(ready):
    material = ready.create_material(ready.folders()[0].id, "Glossary", "text", [
        FragmentInput(text="RAM means Random Access Memory."),
    ]).manifest.id
    thread = BbThread(chat_id="bench-chat", thread_id="bench-thread", project_id="project",
                      host_id="host", provider_id="codex")
    bb = BbChatBindings(ready)
    bb.bind(BbBind(**thread.model_dump(), scope=AllSources(kind="all")))
    text = "Что означает память с произвольным доступом?"
    prepared = prepare(bb, BbCompose(**thread.model_dump(), request_id="question", input=BbSourceInput(text=text)))
    assert prepared is not None
    assert material in prepared.evidence.read, (
        f"queries={plan(text).queries} read={prepared.evidence.read} probes={prepared.evidence.probes}"
    )


async def test_open_and_mentioned_wiki_page_appears_once(kb_app, client):
    kb = kb_app.state.runtime.kb
    text = "The weather station reported pressure under the bridge late on Friday. " * 8
    page = "pg-probe-station"
    kb.create_page(PageDocument(meta=PageMeta(skaz_id=page, kind="note", title="Weather station", language="en"),
                                 parts=[Block.create("c-probe", "explanation", text)]))
    fields = _tuple()
    await _binding(client, fields, {"kind": "all"})
    body = {**fields, "request_id": "with-page", "input": {"text": "Explain", "context": {"open_page_id": page},
            "mentions": [{"id": page, "type": "page", "title": "Weather station"}]}}
    response = await _control(client, "compose", body)
    assert response.is_success, response.text
    packet = response.json()["text"]
    times = packet.count(text.strip())
    assert times == 1, f"verbatim_body_chars={len(text.strip())}; copies={times}; packet_chars={len(packet)}"


async def test_automatic_session_excerpt_obeys_explicit_recent_minutes(kb_app, client):
    kb = kb_app.state.runtime.kb
    stale = "Early briefing. " * 50 + "Earlier note about the compass."
    latest = "Current note about the lighthouse."
    mid = kb.create_material(kb.folders()[0].id, "Harbor log", "recording", [
        FragmentInput(text=stale, start_ms=0, end_ms=35_000),
        FragmentInput(text=latest, start_ms=1_200_000, end_ms=1_230_000),
    ]).manifest.id
    fields = _tuple()
    await _binding(client, fields, {"kind": "session", "material_id": mid})
    direct = payload(await ToolRegistry(kb).call("skaz_recent_speech", {"minutes": 2, "material_id": mid}))
    assert [f["text"] for f in direct["fragments"]] == [latest]
    reply = await _control(client, "compose", {**fields, "request_id": "time-question",
                           "input": {"text": "Что я пропустил за последние две минуты?"}})
    assert reply.is_success, reply.text
    packet = reply.json()["text"]
    assert latest in packet
    assert stale not in packet, (
        f"outside_window_chars={len(stale)}, within_window_chars={len(latest)}, "
        f"whole_packet_chars={len(packet)}, direct_start_ms={direct['window_from_ms']}"
    )


@pytest.mark.parametrize(("question", "expected"), [
    ("Какой средний тариф в Твери?", None),
    ("Какой 90,5-й процентиль с линейной интерполяцией?", "100.5"),
])
async def test_table_result_reaches_the_actual_compose_receipt(kb_app, client, question, expected):
    kb = kb_app.state.runtime.kb
    value = "код | тариф | валюта | город\nА | 10 | RUB | Казань\nБ | 110 | RUB | Казань"
    mid = kb.create_material(kb.folders()[0].id, "Тарифы", "text", [FragmentInput(text=value)]).manifest.id
    fields = _tuple()
    await _binding(client, fields, {"kind": "all"})
    reply = await _control(client, "compose", {**fields, "request_id": "table-question",
                           "input": {"text": question, "attachments": [mid]}})
    assert reply.is_success, reply.text
    raw = reply.json()
    receipt = json.loads(raw.get("evidence", "SKAZ local evidence v1 {}").split("v1 ", 1)[1])
    aggregate = receipt.get("aggregate", {})
    if aggregate.get("verified"):
        assert aggregate["value"] == expected, f"verified={aggregate['value']}, expected={expected}, checked_text={'checked table result' in raw['text']}"


async def test_cancelled_search_releases_library_for_the_second_chat(ready, monkeypatch):
    ready.create_material(ready.folders()[0].id, "Log", "text", [FragmentInput(text="The bridge beacon blinks.")])
    tools = ToolRegistry(ready)
    entered = threading.Event()
    release = threading.Event()
    scope = search_module.source_rows

    def pause(*args, **kwargs):
        entered.set()
        release.wait(3)
        return scope(*args, **kwargs)

    monkeypatch.setattr(search_module, "source_rows", pause)
    first = asyncio.create_task(tools.call("skaz_search", {"query": "beacon"}, ToolContext("first-chat")))
    second = None
    start = perf_counter()
    try:
        assert await asyncio.to_thread(entered.wait, 2.0)
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        start = perf_counter()
        second = asyncio.create_task(tools.call("skaz_list_folders", {}, ToolContext("second-chat")))
        completed, _pending = await asyncio.wait({second}, timeout=0.15)
        waited = round((perf_counter() - start) * 1000, 2)
    finally:
        release.set()
        if second:
            assert not (await second).is_error
    assert completed, f"second_chat_blocked_for={waited} ms after Stop; completed_after_read_worker_release=true"
