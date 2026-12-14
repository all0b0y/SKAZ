"""The bell and individual read marks agree even for a non-contiguous selection."""

from typing import Any

import httpx

from skaz.knowledge.service import KnowledgeService


async def test_read_at_for_quiet_and_selected_rows(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    assert (await kb_client.post("/kb/library", json={})).json()["state"] == "ready"
    kb: KnowledgeService = kb_app.state.runtime.kb
    rows = [kb.notify("material_ready", str(index)) for index in range(5)]
    quiet = kb.notify("connections_found", "Quiet")
    decision = kb.notify("discrepancy", "Decision", requires_action=True)
    for row in (rows[0], rows[2]):
        response = await kb_client.post(f"/kb/notifications/{row.id}/read")
        assert response.status_code == 204

    feed = (await kb_client.get("/kb/notifications")).json()
    marks = {item["id"]: item["read_at"] for item in feed["items"]}
    assert [marks[r.id] is None for r in rows] == [False, True, False, True, True]
    assert marks[quiet.id] == quiet.read_at is not None
    assert marks[decision.id] is None
    assert feed["unread"] == 4
    assert feed["requires_action"] == 1

    await kb_client.post("/kb/notifications/read", json={"up_to_seq": decision.seq})
    feed = (await kb_client.get("/kb/notifications")).json()
    assert all(item["read_at"] for item in feed["items"])
    assert feed["unread"] == 0
    assert feed["requires_action"] == 1
