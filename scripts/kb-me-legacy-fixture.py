"""Prepare synthetic legacy history through a disposable local backend, without an agent turn."""

from __future__ import annotations

import asyncio
import secrets
import sys
import tempfile
from pathlib import Path

import httpx
from skaz.app import create_app
from skaz.config import AppConfig
from skaz.knowledge.chats.model import Message, TextPart
from skaz.knowledge.ids import new_id, utc_now
from skaz.secrets import MemorySecretStore

TRANSCRIPT = "Synthetic legacy message remains readable."


async def prepare(profile: Path) -> str:
    if profile.parent != Path(tempfile.gettempdir()).resolve() or not profile.name.startswith("skaz-me-graph-"):
        raise ValueError("Expected the isolated Me smoke profile.")
    documents = profile / "Documents"
    data = profile / "data"
    if documents.resolve(strict=True) != documents or data.resolve(strict=True) != data:
        raise ValueError("Expected real directories in the isolated profile.")
    token = secrets.token_urlsafe(32)
    config = AppConfig(token=token, data_dir=data, documents_dir=documents, documents_sandbox=documents)
    upstream = httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(599)))
    app = create_app(config, secret_store=MemorySecretStore(), http_client=upstream)
    runtime = app.state.runtime
    try:
        runtime.kb.start()
        assert runtime.kb.view().state == "ready"
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1",
            headers={"Authorization": f"Bearer {token}"},
        ) as client:
            removed = await client.post("/kb/chats", json={"title": "Synthetic retention check"})
            assert removed.status_code == 201
            removed_id = removed.json()["id"]
            declaration = "Use the synthetic example first."
            removed_message = new_id("msg")
            runtime.kb_chats.repo.add_messages(
                [Message(removed_message, removed_id, 0, "user", "done", utc_now(), (TextPart(declaration),))], {},
            )
            graph = runtime.kb_me_graph
            assert graph is not None
            graph.remember(text=declaration, area="chat", chat_id=removed_id, source_id=removed_message,
                           answer_id=removed_message, epoch=graph.current_epoch())
            assert declaration in graph.open().model_dump_json()

            deleted = await client.delete(f"/kb/chats/{removed_id}", params={"keep_experience": "false"})
            assert deleted.status_code == 204
            assert (await client.get(f"/kb/chats/{removed_id}")).status_code == 404
            retained = graph.open().model_dump_json()
            assert declaration not in retained and removed_id not in retained

            created = await client.post("/kb/chats", json={"title": "Synthetic historical chat"})
            assert created.status_code == 201
            chat_id = created.json()["id"]
            runtime.kb_chats.repo.add_messages(
                [Message(new_id("msg"), chat_id, 0, "user", "done", utc_now(), (TextPart(TRANSCRIPT),))],
                {"last_preview": TRANSCRIPT},
            )
            return str(chat_id)
    finally:
        await runtime.kb_chats.close()
        await upstream.aclose()
        runtime.close()


if __name__ == "__main__":
    print(asyncio.run(prepare(Path(sys.argv[1]).resolve(strict=True))))
