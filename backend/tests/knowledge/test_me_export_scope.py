"""Two independent profiles, real stores and ASGI routes. Only the response engine is scripted."""
from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import replace
from pathlib import Path

import httpx
import pytest

from skaz.app import create_app
from skaz.config import AppConfig
from skaz.knowledge.memory.store import Source, add_fact
from skaz.secrets import MemorySecretStore
from tests.conftest import TOKEN

from .test_bb_chat_mcp import _control
from .test_bb_turn_receipts import _compose, _dispatch
from .test_chat_history import FIND, _ask, _open, _rows
from .test_chats_api import Env
from .test_n6_me_chat import _env, answers


@asynccontextmanager
async def _profile(base: AppConfig, root: Path) -> AsyncIterator[Env]:
    documents = root / "Documents"
    documents.mkdir(parents=True)
    config = replace(base, documents_dir=documents, documents_sandbox=root, data_dir=root / "data",
                     me_graph_isolated=True)
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(599))) as network:
        app = create_app(config, secret_store=MemorySecretStore(), http_client=network)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                     base_url="http://127.0.0.1:8765",
                                     headers={"Authorization": f"Bearer {TOKEN}"}) as http:
            try:
                yield await _env(app, http, None)
            finally:
                await app.state.runtime.kb_chats.close()
                app.state.runtime.close()


async def _personal(http: httpx.AsyncClient, name: str) -> None:
    revision = (await http.get("/kb/me")).raise_for_status().json()["revision"]
    saved = await http.post("/kb/me/entries", json={
        "area": "personal", "text": f"I attend {name}.", "expected_revision": revision,
    })
    assert saved.status_code == 201


async def _hide(http: httpx.AsyncClient) -> None:
    revision = (await http.get("/kb/me")).raise_for_status().json()["revision"]
    switched = await http.put("/kb/me/learning", json={"personal": False, "expected_revision": revision})
    assert switched.raise_for_status().json()["personal"] is False


async def test_chat_index_exports_and_health_keep_the_visible_exchange_only(
    tmp_path: Path, kb_config: AppConfig, caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.DEBUG, logger="skaz")
    async with _profile(kb_config, tmp_path / "a") as first, _profile(kb_config, tmp_path / "b") as second:
        pairs = [(first, "AsterCampus", "Lantern"), (second, "WillowCampus", "Chisel")]
        for env, name, _ in pairs:
            await _personal(env.client, name)
        for env, name, term in pairs:
            http = env.client
            chat = (await env.chat())["id"]
            question = f"Explain the term {term}."
            assert (await env.answered(chat, question))["state"] == "done"
            held = "\n".join(m.content for m in answers(env)[-1].messages)
            assert [marker for _, marker, _ in pairs if marker in held] == [name]
            await _hide(http)
            followup = "Now give an example."
            assert (await env.answered(chat, followup))["state"] == "done"
            held = "\n".join(m.content for m in answers(env)[-1].messages)
            assert not any(marker in held for _, marker, _ in pairs)
            found = await http.get("/kb/chats", params={"q": term})
            assert [item["id"] for item in found.raise_for_status().json()] == [chat]
            with env.runtime.kb.db.read() as db:
                indexed = "\n".join(row[0] for row in db.execute("SELECT text FROM chat_fts"))
            assert question in indexed and followup in indexed
            for _, marker, other in pairs:
                assert marker not in indexed and (other in indexed) == (other == term)
            for kind in ("markdown", "text"):
                exported = await http.get(f"/kb/chats/{chat}/export", params={"format": kind})
                body = exported.raise_for_status().json()["content"]
                assert question in body and followup in body and "OK." in body
                assert not any(marker in exported.text for _, marker, _ in pairs)
                assert not any(other in body for _, _, other in pairs if other != term)
            for route in ("/kb/me", "/kb/settings/health?include_agents=false"):
                health = (await http.get(route)).raise_for_status()
                assert health.json() and not any(marker in health.text for _, marker, _ in pairs)
            other_client = second.client if env is first else first.client
            assert (await other_client.get(f"/kb/chats/{chat}/export")).status_code == 404
    assert not any(marker in caplog.text for _, marker, _ in pairs)


async def test_bb_export_and_search_distinguish_a_memory_projection_from_its_spoken_source(
    tmp_path: Path, kb_config: AppConfig, caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.DEBUG, logger="skaz")
    personal = "ReedCampus"
    source = "My orchestra is called Lindenside."
    question = "Explain a change of tempo."
    async with _profile(kb_config, tmp_path / "music") as env:
        http = env.client
        await _personal(http, personal)
        old, grant = await _open(http, "orchestra")
        await _ask(http, old, grant, "source", source, "Understood.")
        with env.runtime.kb.db.write() as db:
            row = db.execute("SELECT id, asked_at, question FROM chat_exchanges WHERE chat_id = ?",
                             (old["chat_id"],)).fetchone()
            assert row["question"] == source
            add_fact(db, "fact", source, [Source(row["id"], old["chat_id"], row["asked_at"], source)])
        fields, grant = await _open(http, "tempo")
        composed = (await _compose(http, fields, "tempo", question)).raise_for_status().json()["text"]
        assert personal in composed and source in composed
        assert (await _dispatch(http, fields, grant, "tempo")).status_code == 204
        done = await _control(http, "complete-turn", {
            **fields, "request_id": "tempo", "answer_id": "answer", "text": "It changes the speed.",
        })
        assert done.status_code == 204
        await _hide(http)
        assert (await http.patch("/kb/memory", json={"enabled": False})).is_success
        current, active = await _open(http, "reading")
        closed = (await _compose(http, current, "reading", question)).raise_for_status().json()["text"]
        assert personal not in closed and "Lindenside" not in closed
        assert (await _dispatch(http, current, active, "reading")).status_code == 204
        assert not await _rows(http, current, active, FIND.format(personal))
        found = await _rows(http, current, active, FIND.format("Lindenside"))
        assert [(item["chat_id"], item["question"]) for item in found] == [(old["chat_id"], source)]
        for chat, text in ((fields, question), (old, source)):
            exported = await _control(http, "export", {**chat, "messages": [
                {"message_id": "u", "role": "user", "text": text},
            ]})
            body = exported.raise_for_status().json()["content"]
            assert text in body and personal not in exported.text
            assert ("Lindenside" in exported.text) == (chat == old)
        health = (await http.get("/kb/settings/health?include_agents=false")).raise_for_status()
        assert personal not in health.text and "Lindenside" not in health.text
    assert personal not in caplog.text and "Lindenside" not in caplog.text
