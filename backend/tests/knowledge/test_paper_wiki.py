"""Paper's wiki feed and single-write notes against an isolated library."""

from typing import Any

import httpx

API = "/kb/wiki/paper"


async def _new(client: httpx.AsyncClient, title: str, text: str) -> dict[str, Any]:
    response = await client.post(f"{API}/note", json={"title": title, "body": text})
    assert response.status_code == 201, response.text
    return dict(response.json())


async def test_catalog_scroll_and_search(kb_client: httpx.AsyncClient) -> None:
    assert (await kb_client.post("/kb/library", json={"path": None})).is_success
    await _new(kb_client, "Abc", "Unrelated")
    beta = await _new(kb_client, "Второй", "The quadratic equation")
    await _new(kb_client, "Alpha", "Лемма")
    stats = (await kb_client.get(f"{API}/stats")).json()
    assert stats["counts"]["note"] == 3
    assert stats["citations"] == 0
    first = (await kb_client.get(API, params={"limit": 2})).json()
    assert [row["title"] for row in first] == ["Abc", "Alpha"]
    assert first[1]["summary"] == "Лемма"
    rows = (await kb_client.get(API, params={"after": first[-1]["id"], "limit": 2})).json()
    assert [row["id"] for row in rows] == [beta["id"]]
    selection = f"{API}/selection"
    names = (await kb_client.get(selection, params={"kind": "note"})).json()
    assert names == [{"id": row["id"], "title": row["title"]} for row in first + rows]
    assert (await kb_client.get(selection, params={"after": first[-1]["id"]})).json() == names[2:]
    assert (await kb_client.get(selection, params={"kind": "concept"})).json() == []
    assert (await kb_client.get(selection, params={"kind": "deck"})).status_code == 422
    assert (await kb_client.get(selection, params={"material_id": "unrelated"})).json() == []
    for query in ("вТоР", "quadra"):
        assert (await kb_client.get(selection, params={"q": query})).json() == names[2:]
        results = (await kb_client.get(API, params={"q": query})).json()
        assert [row["id"] for row in results] == [beta["id"]]
    assert (await kb_client.get(API, params={"kind": "concept"})).json() == []
    assert (await kb_client.get(API, params={"limit": 102})).status_code == 422
    assert (await kb_client.get(API, params={"kind": "deck"})).status_code == 422
    context = (await kb_client.get(f"{API}/context", params={"page_id": beta["id"]})).json()
    assert context["by"] == "user"
    assert context["chats"] == []
    assert (await kb_client.get(API, params={"page_id": beta["id"]})).json() == rows
    missing = await kb_client.post(f"{API}/dismiss", json={"message_id": "missing", "fix_id": "missing"})
    assert missing.status_code == 404


async def test_note_write_is_atomic_and_refuses_conflicts(kb_client: httpx.AsyncClient) -> None:
    assert (await kb_client.post("/kb/library", json={"path": None})).is_success
    page = await _new(kb_client, "Observations", "One\n\nTwo")
    payload = {"page_id": page["id"], "expected": {b["id"]: b["hash"] for b in page["blocks"]}}
    url = f"/kb/wiki/pages/{page['id']}"
    invalid = await kb_client.put(f"{API}/note", json={**payload, "body": "Changed\n\n# Invalid"})
    assert invalid.status_code == 422
    assert (await kb_client.get(url)).json()["blocks"] == page["blocks"]
    changed = await kb_client.put(f"{API}/note", json={**payload, "body": "First\n\nTwo\n\nThree"})
    assert [b["text"] for b in changed.json()["blocks"]] == ["First", "Two", "Three"]
    stale = await kb_client.put(f"{API}/note", json={**payload, "body": "Stale"})
    assert stale.status_code == 409
    assert len((await kb_client.get(f"{url}/history")).json()["versions"]) == 2
    latest = {b["id"]: b["hash"] for b in changed.json()["blocks"]}
    cleared = await kb_client.put(f"{API}/note", json={**payload, "expected": latest, "body": ""})
    assert cleared.json()["blocks"] == []
