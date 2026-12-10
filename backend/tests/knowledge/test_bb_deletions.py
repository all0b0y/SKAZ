from typing import Any

import httpx
import pytest

from tests.conftest import TOKEN


@pytest.mark.asyncio
async def test_delete_requires_archived_tuple_and_confirmation(kb_app: Any) -> None:
    assert kb_app.state.runtime.kb.connect(None).state == "ready"
    transport = httpx.ASGITransport(app=kb_app)
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1/kb/internal/bb/",
                                 headers={"Authorization": f"Bearer {TOKEN}"}) as client:
        thread = {"chat_id": "chat-test", "thread_id": "thread-test", "project_id": "project-test",
                  "host_id": "host-test", "provider_id": "codex"}
        assert (await client.post("bind", json={**thread, "scope": {"kind": "all"}})).status_code == 200
        assert (await client.post("deletions/prepare", json=thread)).status_code == 409
        assert (await client.post("archive", json=thread)).status_code == 200
        assert (await client.post("deletions/finish", json=thread)).status_code == 409
        wrong = {**thread, "thread_id": "other"}
        assert (await client.post("deletions/prepare", json=wrong)).status_code == 409
        assert (await client.post("deletions/prepare", json=thread)).status_code == 204
        assert (await client.get("deletions")).json() == [thread]
        assert (await client.post("restore", json=thread)).status_code == 409
        assert (await client.post("deletions/cancel", json=thread)).status_code == 204
        assert (await client.post("restore", json=thread)).status_code == 200
        assert (await client.post("archive", json=thread)).status_code == 200
        assert (await client.post("deletions/prepare", json=thread)).status_code == 204
        assert (await client.post("deletions/finish", json=thread)).status_code == 204
        assert (await client.get("bindings/chat-test")).status_code == 404
        assert (await client.get("deletions")).json() == []
