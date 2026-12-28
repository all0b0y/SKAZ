"""``/kb/materials/{id}/ingest``, ``/kb/jobs``, ``/kb/settings/wiki`` over ASGI with the bearer token."""
from __future__ import annotations

import asyncio
from typing import Any

import httpx
import pytest

from skaz.knowledge.agents.codex import classify
from skaz.knowledge.agents.engine import AgentTurn, Completed, Failed, TextDelta
from skaz.knowledge.agents.fake import FakeEngine, ScriptItem
from skaz.knowledge.ingest import prompts
from skaz.knowledge.ingest.service import IngestService
from tests.knowledge.ingest_support import (
    PatternDetector,
    ScriptedWiki,
    add_material,
    block,
    cite,
    concept,
    concepts,
    settle,
)
from tests.knowledge.test_ingest_pipeline import CONCEPTS_OK, NOTES_OK


async def test_ingest_routes_require_the_token(kb_app: Any) -> None:
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=kb_app),
                                 base_url="http://127.0.0.1:8765") as anonymous:
        assert (await anonymous.get("/kb/jobs")).status_code == 401
        assert (await anonymous.get("/kb/settings/wiki")).status_code == 401
        assert (await anonymous.post("/kb/materials/mat-x/ingest")).status_code == 401


async def test_wiki_settings_defaults_and_partial_updates(kb_client: httpx.AsyncClient) -> None:
    defaults = (await kb_client.get("/kb/settings/wiki")).json()
    assert defaults == {"wiki_language": "en", "wiki_language_chosen": False, "wiki_engine": None,
                        "wiki_model": None, "wiki_effort": None, "wiki_remembered": {},
                        "auto_add_files_links": True, "auto_add_text": False,
                        # W2: background connections need the user's permission; corrections are automatic.
                        "background_connections": False, "auto_corrections": True,
                        "write_notes_automatically": False,
                        # C1-d: provisional until measured on the user's real run.
                        "wiki_budget_characters": 2_000_000}
    updated = (await kb_client.put("/kb/settings/wiki", json={"wiki_language": "ru",
                                                              "wiki_engine": "claude_code"})).json()
    assert updated["wiki_language"] == "ru" and updated["wiki_language_chosen"] is True
    assert updated["wiki_engine"] == "claude_code" and updated["auto_add_files_links"] is True
    cleared = (await kb_client.put("/kb/settings/wiki",
                                   json={"wiki_engine": None, "auto_add_text": True})).json()
    assert cleared["wiki_engine"] is None and cleared["auto_add_text"] is True
    assert cleared["wiki_language"] == "ru"
    assert (await kb_client.put("/kb/settings/wiki", json={"wiki_language": "русский"})).status_code == 422
    assert (await kb_client.put("/kb/settings/wiki", json={"wiki_engine": "gpt"})).status_code == 422
    assert (await kb_client.put("/kb/settings/wiki", json={"unknown": 1})).status_code == 422


async def test_ingest_job_lifecycle_over_http(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    await kb_client.post("/kb/library", json={})
    runtime = kb_app.state.runtime
    ingest: IngestService = runtime.kb_ingest
    material_id = add_material(runtime.kb, "Физика", "Лекция 8")

    # Before the engine registry and the detector are wired, the job fails with a plain reason.
    started = await kb_client.post(f"/kb/materials/{material_id}/ingest")
    assert started.status_code == 202 and started.json()["state"] in ("queued", "running")
    await settle(lambda: not ingest.active_jobs())
    failed = (await kb_client.get(f"/kb/jobs/{started.json()['id']}")).json()
    assert failed["state"] == "failed" and failed["can_retry"] is True and "Retry" not in failed["label"]
    # No agent connected: the failure says which kind of problem it is (G4), the material too.
    assert failed["error_code"] == "AGENT_UNAVAILABLE", failed["error"]
    wiki_view = (await kb_client.get(f"/kb/materials/{material_id}")).json()["wiki"]
    assert (wiki_view["state"], wiki_view["error_code"]) == ("failed", "AGENT_UNAVAILABLE")

    gate = asyncio.Event()
    wiki = ScriptedWiki(notes=[NOTES_OK], concepts=[CONCEPTS_OK], gate=gate)
    ingest.engines = lambda _engine_id: wiki.engine
    ingest.detector = PatternDetector()
    job = (await kb_client.post(f"/kb/materials/{material_id}/ingest")).json()
    await settle(lambda: bool(wiki.engine.active_runs()))
    busy = await kb_client.post(f"/kb/materials/{material_id}/ingest")
    assert busy.status_code == 409
    assert busy.json() == {"detail": "This material is already being added to the wiki."}
    running = (await kb_client.get(f"/kb/jobs/{job['id']}")).json()
    # W2: a recording's first agent turn is the recognition check, before the notes.
    assert running["label"] == "Checking recognition" and running["step"] == "checking_recognition"
    gate.set()
    await settle(lambda: not ingest.active_jobs())
    done = (await kb_client.get(f"/kb/jobs/{job['id']}")).json()
    assert done["state"] == "done" and done["label"] == "Done" and done["can_retry"] is False
    assert done["progress"]["concepts_created"] == 2 and done["progress"]["parts_total"] == 1
    assert done["journal"] and all(set(entry) == {"at", "message"} for entry in done["journal"])

    listed = (await kb_client.get("/kb/jobs", params={"material_id": material_id})).json()
    assert [item["id"] for item in listed] == [job["id"], started.json()["id"]]
    assert (await kb_client.get("/kb/jobs", params={"material_id": "mat-none"})).json() == []
    finished = await kb_client.post(f"/kb/jobs/{job['id']}/cancel")
    assert finished.status_code == 409
    assert (await kb_client.get("/kb/jobs/job-missing")).status_code == 404
    assert (await kb_client.post("/kb/jobs/job-missing/cancel")).status_code == 404
    assert (await kb_client.post("/kb/materials/mat-missing/ingest")).status_code == 404
    pages = (await kb_client.get("/kb/wiki/pages", params={"kind": "concept"})).json()
    assert sorted(page["title"] for page in pages) == ["Температура", "Энтропия (entropy)"]


async def test_cancel_over_http(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    await kb_client.post("/kb/library", json={})
    runtime = kb_app.state.runtime
    ingest: IngestService = runtime.kb_ingest
    wiki = ScriptedWiki(notes=[NOTES_OK], gate=asyncio.Event())
    ingest.engines = lambda _engine_id: wiki.engine
    ingest.detector = PatternDetector()
    material_id = add_material(runtime.kb, "Физика", "Лекция 8")
    job = (await kb_client.post(f"/kb/materials/{material_id}/ingest")).json()
    await settle(lambda: bool(wiki.engine.active_runs()))
    cancelled = (await kb_client.post(f"/kb/jobs/{job['id']}/cancel")).json()
    assert cancelled["state"] == "cancelled" and cancelled["label"] == "Cancelled" and cancelled["can_retry"]


async def test_library_not_connected_refuses_ingest(kb_client: httpx.AsyncClient) -> None:
    response = await kb_client.post("/kb/materials/mat-x/ingest")
    assert response.status_code == 503


@pytest.mark.parametrize("stop", ["before", "after", "midstream"])
async def test_context_limit_keeps_only_verified_wiki_preview(
    kb_app: Any, kb_client: httpx.AsyncClient, stop: str,
) -> None:
    await kb_client.post("/kb/library", json={})
    runtime = kb_app.state.runtime
    ingest: IngestService = runtime.kb_ingest
    material = add_material(runtime.kb, "Physics", "Fixture")
    path = f"/kb/materials/{material}/ingest"
    ingest.detector = PatternDetector()

    async def run() -> dict[str, Any]:
        response = await kb_client.post(path)
        assert response.status_code == 202, response.text
        job_id = response.json()["id"]
        await settle(lambda: not ingest.active_jobs())
        return dict((await kb_client.get(f"/kb/jobs/{job_id}")).json())

    statement = "Verifiable entropy claim."
    quote = "Энтропия — это мера беспорядка системы."
    entropy = concept("Fixture entropy", None, [block("from_source", statement, cite(1, quote))])
    temperature = concept("Fixture temperature", None, [block("from_source", "A separate temperature fact.",
                          cite(2, "Температура показывает среднюю кинетическую энергию частиц."))])
    unverified = concept("Rejected", None, [block("from_source", "Unsupported", cite(2, "Invented quote"))])
    old = ScriptedWiki(concepts=[CONCEPTS_OK])
    ingest.engines = lambda _: old.engine
    assert (await run())["state"] == "done"
    existing = (await kb_client.get("/kb/wiki/pages", params={"kind": "concept"})).json()
    assert existing
    previous = [(await kb_client.get(f"/kb/wiki/pages/{page['id']}")).json() for page in existing]
    pinned = await kb_client.put("/kb/settings/wiki", json={
        "wiki_engine": "codex", "wiki_model": "fake-model",
    })
    assert pinned.is_success

    sent = 0

    def interrupted(turn: AgentTurn) -> list[ScriptItem]:
        nonlocal sent
        assert turn.response_schema is not None
        if turn.response_schema["title"] != prompts.CONCEPTS_SCHEMA_TITLE:
            return [TextDelta("", '{"corrections": []}'), Completed("")]
        sent += 1
        if stop == "after" and sent == 1:
            return [TextDelta("", concepts(entropy, unverified, more=True)), Completed("")]
        kind, reason = classify("contextWindowExceeded")
        failure = Failed("", kind, reason, unsent=stop != "midstream", permanent=stop != "midstream")
        if stop == "midstream":
            closed_items = concepts(entropy, unverified, more=True).rsplit("]", 1)[0]
            return [TextDelta("", closed_items + ',{"title_in_wiki_language":"Broken'), failure]
        return [failure]

    engine = FakeEngine("codex", script=interrupted)
    ingest.engines = lambda _: engine
    failed = await run()
    assert failed["state"] == "failed" and failed["error_code"] == "CONTEXT_LIMIT"
    assert failed["engine_pause"] is None
    assert sent == (2 if stop == "after" else 1)
    assert "too long" in failed["error"]
    listed = (await kb_client.get("/kb/jobs", params={"material_id": material})).json()
    assert listed[0] == failed
    if stop != "before":
        [shown] = failed["partial_wiki"]["blocks"]
        assert shown["text"] == statement
        [evidence] = shown["citations"]
        assert (evidence["material_id"], evidence["seg"], evidence["quote"], evidence["start_ms"]) == (
            material, 1, quote, 0,
        )
    else:
        assert failed["partial_wiki"] is None
    assert (await kb_client.get("/kb/wiki/pages", params={"kind": "concept"})).json() == existing
    assert [(await kb_client.get(f"/kb/wiki/pages/{page['id']}")).json() for page in existing] == previous

    remaining = [entropy, temperature] if stop == "before" else [temperature]
    retry = ScriptedWiki(concepts=[concepts(*remaining)])
    ingest.engines = lambda _: retry.engine
    done = await run()
    assert done["state"] == "done" and done["partial_wiki"] is None
    pages = (await kb_client.get("/kb/wiki/pages", params={"kind": "concept"})).json()
    fixture = [page for page in pages if page["title"].startswith("Fixture ")]
    assert sorted(page["title"] for page in fixture) == ["Fixture entropy", "Fixture temperature"]
    entropy_page = next(page for page in fixture if page["title"] == "Fixture entropy")
    draft = (await kb_client.get(f"/kb/wiki/pages/{entropy_page['id']}")).json()
    [claim] = [item for item in draft["blocks"] if item["kind"] == "from_source"]
    assert claim["text"].startswith(statement)
    assert [item["quote"] for item in claim["citations"]] == [quote]
