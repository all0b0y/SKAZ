"""Create decks from the exact source-backed cards shown in Preview."""

import asyncio
import json
import re
from typing import Any

import httpx
import pytest

from skaz.knowledge.agents.engine import AgentTurn
from skaz.knowledge.agents.fake import FakeEngine, Gate, ScriptItem
from skaz.knowledge.markdown.page import Block, Cite, PageDocument, PageMeta
from skaz.knowledge.markdown.source import FragmentInput

from .chat_support import text
from .ingest_support import PatternDetector, settle

DECKS = "/kb/study/decks"
PREVIEW = DECKS + "/preview"


def _card(question: str, answer: str, source: str, quote: str, seg: int = 1) -> dict[str, Any]:
    return {"question": question, "answer": answer,
            "citations": [{"material_id": source, "seg": seg, "quote": quote}]}


def _agent(app: Any, cards: list[dict[str, Any]] | None, gate: asyncio.Event | None = None) -> FakeEngine:
    def script(turn: AgentTurn) -> list[ScriptItem]:
        if not turn.response_schema or turn.response_schema["title"] != "skaz_study_deck":
            return text("OK")
        reply = text(json.dumps({"cards": cards}, ensure_ascii=False) if cards is not None else "Bad JSON")
        return [Gate(gate), *reply] if gate is not None else reply

    engine = FakeEngine("codex", script=script)
    ingest = app.state.runtime.kb_ingest
    ingest.engines = lambda _engine_id: engine
    ingest.detector = PatternDetector()
    return engine


def _material(kb: Any, title: str, *fragments: str) -> str:
    folder = kb.create_folder(title)
    material = kb.create_material(
        folder.id, title, "text", [FragmentInput(text=item) for item in fragments], languages=("en",),
    )
    return str(material.manifest.id)


@pytest.mark.parametrize("count", [None, 2])
async def test_deck_preview_is_saved(kb_app: Any, kb_client: httpx.AsyncClient, count: int | None) -> None:
    """[feature:wiki.deck] [feature:materials.cards] Check previews, job lifecycle and saved content."""
    await kb_client.post("/kb/library", json={})
    kb = kb_app.state.runtime.kb
    folder = kb.create_folder("Physics")
    material = kb.create_material(
        folder.id, "Units", "text",
        [FragmentInput(text="A volt is one joule per coulomb. One kilovolt equals 1000 volts.")],
        languages=("en",),
    )
    key = material.manifest.id
    kb.create_page(PageDocument(
        meta=PageMeta(skaz_id="pg-mine", kind="note", title="My lecture", language="en"),
        parts=[Block.create("c-one", "user_note", "The resistance was 50 ohms.", owner="user")],
    ))
    engine = _agent(kb_app, [
        _card("What is a volt?", "One joule per coulomb", key, "A volt is one joule per coulomb."),
        _card("The resistance was ____ ohms.", "50", "pg-mine", "The resistance was 50 ohms."),
        _card("How many volts make a kilovolt?", "1000", key, "One kilovolt equals 1000 volts."),
    ])
    body = {"sources": [key, "pg-mine"], "count": count, "kind": "mix", "title": "Quick review"}
    other = {**body, "title": "Other window", "sources": ["pg-mine", key]}
    url = "/kb/study/decks"
    response, again = await asyncio.gather(
        kb_client.post(PREVIEW, json=body), kb_client.post(PREVIEW, json=other),
    )
    assert response.status_code == 200, response.text
    assert again.status_code == 200, again.text
    assert re.fullmatch(r'"[0-9a-f]{64}"', response.headers["etag"])
    assert again.headers["etag"] == response.headers["etag"]
    assert again.json() == {**response.json(), "title": "Other window"}
    assert len(engine.turns) == 1
    assert "The resistance was 50 ohms." in engine.turns[0].messages[-1].content
    cards = response.json()["cards"]
    assert len(cards) == (count or 3)
    assert cards[0]["kind"] == "qa" and "volt" in cards[0]["front"]
    assert cards[1]["kind"] == "cloze" and cards[1]["back"] == "50"
    assert {c["source"] for c in cards} == {key, "pg-mine"}
    assert not kb.pages(kind="deck")
    request = await kb_client.post(
        url, json={**body, "title": "Final title"}, headers={"If-Match": response.headers["etag"]},
    )
    assert request.status_code == 202, request.text
    job_id = request.json()["id"]
    await kb_app.state.runtime.kb_wiki.jobs.wait(job_id)
    job = (await kb_client.get(f"/kb/jobs/{job_id}")).json()
    assert job["state"] == "done", job
    assert job["progress"]["blocks_written"] == len(cards)
    page = kb.pages(kind="deck")[0]
    assert request.headers["location"] == f"{DECKS}/{page.id}"
    assert request.json()["material_id"] is None and job["material_id"] is None
    assert page.title == "Final title"
    assert len(engine.turns) == 1
    assert "#^c-one|My lecture]]" in (kb.require().root / page.rel_path).read_text(encoding="utf-8")
    saved = (await kb_client.get(f"{url}/{page.id}")).json()["cards"]
    assert [(c["question"], c["answer"]) for c in saved] == [(c["front"], c["back"]) for c in cards]
    assert saved[0]["citations"][0]["material_id"] == key
    assert saved[1]["basis"] == "source"


@pytest.mark.parametrize("count", [None, 10])
async def test_sparse_deck_uses_verbatim_context_without_padding(
    kb_app: Any, kb_client: httpx.AsyncClient, count: int | None,
) -> None:
    """[feature:wiki.deck] Keep short facts even when they share a paragraph, including unspaced text."""
    await kb_client.post("/kb/library", json={})
    kb = kb_app.state.runtime.kb
    folder = kb.create_folder("Physics")
    text = "冰是固态的水。水在100度沸腾。"
    material = kb.create_material(folder.id, "Water", "text", [FragmentInput(text=text)], languages=("zh",))
    engine = _agent(kb_app, [
        _card("什么是冰？", "固态的水", material.manifest.id, text),
        _card("水在____度沸腾。", "100", material.manifest.id, text),
    ])
    body = {"sources": [material.manifest.id], "count": count, "kind": "mix"}
    url = "/kb/study/decks"
    preview = await kb_client.post(f"{url}/preview", json=body)
    assert preview.status_code == 200, preview.text
    cards = preview.json()["cards"]
    assert [(c["front"], c["back"]) for c in cards] == [
        ("什么是冰？", "固态的水"), ("水在____度沸腾。", "100"),
    ]
    response = await kb_client.post(url, json=body)
    assert response.status_code == 202
    job_id = response.json()["id"]
    await kb_app.state.runtime.kb_wiki.jobs.wait(job_id)
    deck = kb.pages(kind="deck")[0]
    saved = (await kb_client.get(f"{url}/{deck.id}")).json()["cards"]
    assert [(c["question"], c["answer"]) for c in saved] == [(c["front"], c["back"]) for c in cards]
    assert all(c["citations"][0]["quote"] == text for c in saved)
    assert len(engine.turns) == 1


async def test_long_passage_keeps_its_last_fact(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    """[feature:materials.cards] Text without sentence breaks still yields reviewable facts."""
    await kb_client.post("/kb/library", json={})
    kb = kb_app.state.runtime.kb
    folder = kb.create_folder("Physics")
    text = ("After holding the wire at a constant temperature and recording the signal " * 700
            + "the measured voltage was 12 volts")
    material = kb.create_material(folder.id, "Wire", "text", [FragmentInput(text=text)])
    engine = _agent(kb_app, [
        _card("the measured voltage was ____ volts", "12", material.manifest.id,
              "the measured voltage was 12 volts"),
        _card("What was the voltage?", "12", material.manifest.id, "the measured voltage was 12 volts"),
    ])
    response = await kb_client.post("/kb/study/decks/preview", json={
        "sources": [material.manifest.id], "count": None, "kind": "cloze",
    })
    assert response.status_code == 200, response.text
    assert len(engine.turns) > 1
    assert all(t.tools is None and t.web is None for t in engine.turns)
    assert all(len(t.messages[-1].content) <= 24_000 for t in engine.turns)
    assert "the measured voltage was 12 volts" in engine.turns[-1].messages[-1].content
    assert len(response.json()["cards"]) == 1
    last = response.json()["cards"][-1]
    assert last["back"] == "12"
    assert last["front"].replace("____", "12") in text


async def test_direct_create_checks_every_citation_and_card_kind(
    kb_app: Any, kb_client: httpx.AsyncClient,
) -> None:
    """[feature:materials.cards] Keep a checked card among fictitious and out-of-scope answers."""
    await kb_client.post("/kb/library", json={})
    kb = kb_app.state.runtime.kb
    first = "The lamp draws five watts."
    second = "The wire is ten metres long."
    key = _material(kb, "Lamp", first)
    other = _material(kb, "Wire", second)
    good = _card("What power does the lamp draw?", "Five watts.", key, first)
    foreign = _card("How long is the wire?", "Ten metres.", other, second)
    engine = _agent(kb_app, [
        {"question": "No answer"},
        {"question": "Prior?", "answer": "Fact", "basis": "agent"},
        foreign,
        _card("Unknown fragment?", "Yes", key, first, seg=3),
        _card("Tiny quote?", "Yes", key, "lamp"),
        _card("The lamp draws ____ watts.", "five", key, first),
        _card("A fake claim?", "Ten", key, second),
        {**good, "question": "Unrelated citation?", "citations": good["citations"] + foreign["citations"]},
        good, good,
    ])
    response = await kb_client.post(DECKS, json={"sources": [key], "kind": "qa", "count": None})
    assert response.status_code == 202, response.text
    await kb_app.state.runtime.kb_wiki.jobs.wait(response.json()["id"])
    saved = (await kb_client.get(response.headers["location"])).json()["cards"]
    assert [(c["question"], c["answer"]) for c in saved] == [(good["question"], good["answer"])]
    assert saved[0]["citations"][0]["quote"] == first
    assert len(engine.turns) == 1
    assert second not in engine.turns[0].messages[-1].content


async def test_selected_page_grants_only_its_cited_words(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    """[feature:wiki.deck] A wiki citation never authorizes the rest of the underlying material."""
    await kb_client.post("/kb/library", json={})
    kb = kb_app.state.runtime.kb
    quote, secret = "A week has seven days.", "The class meets on Friday."
    key = _material(kb, "Time", f"{quote} {secret}")
    kb.create_page(PageDocument(
        meta=PageMeta(skaz_id="pg-week", kind="concept", title="Week", language="en", sources=(key,)),
        parts=[Block.create("c-day", "from_source", "Days in one week", cites=(Cite(key, 1, quote),))],
    ))
    engine = _agent(kb_app, [
        _card("How many days in a week?", "Seven", key, quote),
        _card("Which day?", "Friday", key, secret),
        _card("What does the agent say?", "Days", "pg-week", "Days in one week"),
    ])
    body = {"sources": ["pg-week"], "count": None, "kind": "qa"}
    preview = await kb_client.post(PREVIEW, json=body)
    assert preview.status_code == 200, preview.text
    assert [(c["front"], c["source"]) for c in preview.json()["cards"]] == [
        ("How many days in a week?", "pg-week"),
    ]
    prompt = engine.turns[0].messages[-1].content
    assert quote in prompt and secret not in prompt
    job = await kb_client.post(DECKS, json=body)
    await kb_app.state.runtime.kb_wiki.jobs.wait(job.json()["id"])
    saved = (await kb_client.get(job.headers["location"])).json()["cards"]
    assert saved[0]["citations"][0]["material_id"] == key
    assert saved[0]["citations"][0]["quote"] == quote


@pytest.mark.parametrize("retired", [True, False])
async def test_deck_never_treats_retired_statements_or_agent_explanations_as_user_notes(
    kb_app: Any, kb_client: httpx.AsyncClient, retired: bool,
) -> None:
    """[feature:wiki.deck] Keep rejected evidence and unsupported prose out of both routes."""
    await kb_client.post("/kb/library", json={})
    kb = kb_app.state.runtime.kb
    wrong = "A week has eight days."
    key = _material(kb, "Week", wrong)
    item = (Block.create("c-old", "from_source", f"~~{wrong}~~ Set aside.", owner="user_edited",
                         cites=(Cite(key, 1, wrong),), attrs=(("retired", "1"),))
            if retired else Block.create("c-extra", "explanation", wrong))
    kb.create_page(PageDocument(
        meta=PageMeta(skaz_id="pg-time", kind="concept", title="Time", language="en", sources=(key,)),
        parts=[item],
    ))
    engine = _agent(kb_app, [_card("Days in a week?", "Eight", "pg-time", wrong)])
    body = {"sources": ["pg-time"], "count": None, "kind": "qa"}
    assert (await kb_client.post(PREVIEW, json=body)).status_code == 422
    assert (await kb_client.post(DECKS, json=body)).status_code == 422
    assert not engine.turns
    assert not kb.pages(kind="deck")


async def test_preview_is_bound_to_source_version_across_windows(
    kb_app: Any, kb_client: httpx.AsyncClient,
) -> None:
    """[feature:materials.cards] An old window cannot save a newer window's different preview."""
    await kb_client.post("/kb/library", json={})
    kb = kb_app.state.runtime.kb
    first, second = "Copper conducts electricity.", "Quartz is an insulator."
    key = _material(kb, "Lecture", first, second)
    excluded = kb.require().locate_material(key) / ".skaz" / "excluded.json"
    excluded.write_text("[2]", encoding="utf-8")
    engine = _agent(kb_app, [
        _card("Conductor?", "Copper", key, first),
        _card("Insulator?", "Quartz", key, second, seg=2),
    ])
    body = {"sources": [key], "kind": "qa", "count": None}
    bad = await kb_client.post(DECKS, json=body, headers={"If-Match": "missing"})
    assert bad.status_code == 412 and not engine.turns
    before = await kb_client.post(PREVIEW, json=body)
    assert before.status_code == 200, before.text
    assert [c["back"] for c in before.json()["cards"]] == ["Copper"]
    prompt = engine.turns[0].messages[-1].content
    assert first in prompt and second not in prompt
    headers = {"If-Match": before.headers["etag"]}
    excluded.write_text("[1]", encoding="utf-8")
    assert (await kb_client.post(DECKS, json=body)).status_code == 409
    assert (await kb_client.post(DECKS, json=body, headers=headers)).status_code == 412
    assert len(engine.turns) == 1
    after = await kb_client.post(PREVIEW, json=body)
    assert [c["back"] for c in after.json()["cards"]] == ["Quartz"]
    assert after.headers["etag"] != before.headers["etag"]
    assert (await kb_client.post(DECKS, json=body, headers=headers)).status_code == 412
    assert len(engine.turns) == 2 and not kb.pages(kind="deck")


async def test_bad_agent_response_does_not_generate_fallback_cards(
    kb_app: Any, kb_client: httpx.AsyncClient,
) -> None:
    """[feature:materials.cards] Fail explicitly, then allow another try without a poisoned preview."""
    await kb_client.post("/kb/library", json={})
    kb = kb_app.state.runtime.kb
    quote = "The voltage was twelve volts."
    key = _material(kb, "Circuit", quote)
    body = {"sources": [key], "count": None, "kind": "qa"}
    _agent(kb_app, None)
    response = await kb_client.post(PREVIEW, json=body)
    assert response.status_code == 503, response.text
    _agent(kb_app, [_card("How many?", "Ten", key, "The voltage was ten volts.")])
    assert (await kb_client.post(DECKS, json=body)).status_code == 422
    assert not kb.pages(kind="deck")
    _agent(kb_app, [_card("How many?", "Twelve", key, quote)])
    assert (await kb_client.post(PREVIEW, json=body)).status_code == 200


@pytest.mark.parametrize("failure", ["budget", "model", "no_agent"])
async def test_no_call_outside_the_wiki_budget_and_profile(
    kb_app: Any, kb_client: httpx.AsyncClient, failure: str,
) -> None:
    """[feature:materials.cards] The wiki budget and chosen model apply before dispatch."""
    await kb_client.post("/kb/library", json={})
    runtime = kb_app.state.runtime
    quote = "The instrument measures current. "
    key = _material(runtime.kb, "Physics", quote * 400)
    engine = _agent(kb_app, [_card("What does it measure?", "Current", key, quote)])
    if failure == "budget":
        runtime.kb_ingest.update_settings(budget=10_000)
    elif failure == "model":
        runtime.kb_ingest.update_settings(engine="codex", model="unavailable")
    else:
        runtime.kb_ingest.engines = lambda _: None
    body = {"sources": [key], "count": None, "kind": "qa"}
    response = await kb_client.post(PREVIEW, json=body)
    assert response.status_code == 503, response.text
    assert failure != "budget" or "budget" in response.json()["detail"]
    assert not engine.turns and not runtime.kb.pages(kind="deck")


async def test_edit_during_agent_generation_discards_the_result(
    kb_app: Any, kb_client: httpx.AsyncClient,
) -> None:
    """[feature:materials.cards] A fragment may be excluded while the engine is working."""
    await kb_client.post("/kb/library", json={})
    kb = kb_app.state.runtime.kb
    quote = "The lamp draws five watts."
    key = _material(kb, "Lamp", quote)
    gate = asyncio.Event()
    engine = _agent(kb_app, [_card("Power?", "Five watts", key, quote)], gate)
    body = {"sources": [key], "kind": "qa", "count": None}
    request = asyncio.create_task(kb_client.post(PREVIEW, json=body))
    try:
        await settle(lambda: bool(engine.active_runs()))
        excluded = kb.require().locate_material(key) / ".skaz" / "excluded.json"
        excluded.write_text("[1]", encoding="utf-8")
    finally:
        gate.set()
    result = await request
    assert result.status_code == 409, result.text
    assert "etag" not in result.headers and not kb.pages(kind="deck")
    excluded.write_text("[]", encoding="utf-8")
    assert (await kb_client.post(PREVIEW, json=body)).status_code == 200
    assert len(engine.turns) == 2


async def test_unreadable_note_does_not_reuse_last_indexed_version(
    kb_app: Any, kb_client: httpx.AsyncClient,
) -> None:
    """[feature:wiki.deck] A corrupt external edit cannot leak old content into a new deck."""
    await kb_client.post("/kb/library", json={})
    kb = kb_app.state.runtime.kb
    quote = "The resistance was 50 ohms."
    kb.create_page(PageDocument(
        meta=PageMeta(skaz_id="pg-mine", kind="note", title="Lecture", language="en"),
        parts=[Block.create("c-one", "user_note", quote, owner="user")],
    ))
    engine = _agent(kb_app, [_card("Resistance?", "50 ohms", "pg-mine", quote)])
    body = {"sources": ["pg-mine"], "count": None, "kind": "qa"}
    preview = await kb_client.post(PREVIEW, json=body)
    assert preview.status_code == 200, preview.text
    file = kb.require().root / kb.page("pg-mine").rel_path
    file.write_bytes(b"\xff")
    headers = {"If-Match": preview.headers["etag"]}
    assert (await kb_client.post(DECKS, json=body, headers=headers)).status_code == 412
    assert (await kb_client.post(PREVIEW, json=body)).status_code == 404
    assert len(engine.turns) == 1 and not kb.pages(kind="deck")
