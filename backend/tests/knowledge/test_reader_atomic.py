"""A selection is one operation even when its ranges cross pages."""
import asyncio
from typing import Any

import httpx

from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.markdown.source import FragmentInput


async def test_selection_retries_and_source_change(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    await kb_client.post("/kb/library", json={})
    kb = kb_app.state.runtime.kb
    material = kb.create_material(INBOX_ID, "Two", "book", [
        FragmentInput(text="First paragraph", page=1), FragmentInput(text="Last line", page=2),
    ])
    base = f"/kb/materials/{material.manifest.id}"
    version = (await kb_client.get(base)).json()["version"]
    url = base + "/annotations/batch"
    pieces: list[dict[str, Any]] = [
        {"anchor": {"fragment_id": f"seg-{i}", "start": 0, "end": len(word), "quote": word, "page": i},
         "style": "underline", "color": "blue"} for i, word in enumerate(["First", "Last"], 1)
    ]
    payload = {"operation": "reader-op-123456", "version": version, "parts": pieces}
    pieces[1]["anchor"]["quote"] = "Lost"
    assert (await kb_client.post(url, json=payload)).status_code == 422
    assert (await kb_client.get(base + "/annotations")).json()["annotations"] == []
    pieces[1]["anchor"]["quote"] = "Last"
    commits = await asyncio.gather(*(kb_client.post(url, json=payload) for _ in range(2)))
    assert all(r.status_code == 201 for r in commits)
    assert commits[0].json() == commits[1].json()
    assert len(commits[0].json()["annotations"]) == 2
    assert (await kb_client.post(url, json={**payload, "parts": pieces[:1]})).status_code == 422
    assert (await kb_client.post(url, json={**payload, "version": "0"*64})).status_code == 422
    assert (await kb_client.post(url, json={**payload, "operation": "reader-op-222222"})).status_code == 201
    assert len((await kb_client.get(base + "/annotations")).json()["annotations"]) == 4
