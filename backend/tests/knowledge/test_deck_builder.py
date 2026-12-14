"""Create decks from the exact source-backed cards shown in Preview."""

from typing import Any

import httpx
import pytest

from skaz.knowledge.markdown.page import Block, PageDocument, PageMeta
from skaz.knowledge.markdown.source import FragmentInput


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
    body = {"sources": [key, "pg-mine"], "count": count, "kind": "mix", "title": "Quick review"}
    url = "/kb/study/decks"
    response = await kb_client.post(f"{url}/preview", json=body)
    assert response.status_code == 200, response.text
    cards = response.json()["cards"]
    assert len(cards) == (count or 3)
    assert cards[0]["kind"] == "qa" and "volt" in cards[0]["front"]
    assert cards[1]["kind"] == "cloze" and cards[1]["back"] == "50"
    assert {c["source"] for c in cards} == {key, "pg-mine"}
    assert not kb.pages(kind="deck")
    request = await kb_client.post(url, json=body)
    assert request.status_code == 202
    job_id = request.json()["id"]
    await kb_app.state.runtime.kb_wiki.jobs.wait(job_id)
    job = (await kb_client.get(f"/kb/jobs/{job_id}")).json()
    assert job["state"] == "done", job
    assert job["progress"]["blocks_written"] == len(cards)
    page = kb.pages(kind="deck")[0]
    saved = (await kb_client.get(f"{url}/{page.id}")).json()["cards"]
    assert [(c["question"], c["answer"]) for c in saved] == [(c["front"], c["back"]) for c in cards]
    assert saved[0]["citations"][0]["material_id"] == key
    assert saved[1]["basis"] == "source"
