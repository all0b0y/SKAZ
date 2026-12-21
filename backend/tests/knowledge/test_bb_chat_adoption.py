"""First SDK turns are allowed only for desktop-approved metadata shells."""
from __future__ import annotations

from typing import Any

import pytest

from skaz.knowledge.markdown.source import FragmentInput
from tests.knowledge.ingest_support import add_material
from tests.knowledge.test_b2_funnel import REAL_ABSTRACT
from tests.knowledge.test_fx3_explore_discuss import QUESTION, ask, seed_finding
from tests.knowledge.test_fx3_explore_discuss import env as env

CONTROL = "/kb/internal/bb"


def target(chat_id: str) -> dict[str, str]:
    return {
        "chat_id": chat_id, "thread_id": "native-discuss", "project_id": "native-project",
        "host_id": "native-host", "provider_id": "acp-opencode",
    }


async def test_discuss_adopts_only_current_finding_and_keeps_old_history(
    env: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    finding = seed_finding(env.runtime)
    path = f"/kb/explore/findings/{finding}/discuss"
    old = (await env.client.post(path)).json()["chat_id"]
    await ask(env, old, "Earlier legacy question")
    monkeypatch.setenv("SKAZ_AGENT_RUNTIME", "bb")
    opened = await env.client.post(path)
    assert opened.status_code == 200, opened.text
    chat_id = opened.json()["chat_id"]
    assert chat_id != old and (await env.client.post(path)).json()["chat_id"] == chat_id
    archived = (await env.client.get(f"/kb/chats/{old}")).json()
    assert archived["messages"] and archived["discuss_finding"]["finding_id"] == finding
    assert (await env.client.get(f"{CONTROL}/adoption/{old}")).status_code == 404
    current = (await env.client.get(f"/kb/chats/{chat_id}")).json()
    assert current["messages"] == [] and current["discuss_finding"]["finding_id"] == finding
    scope = {"kind": "finding", "finding_id": finding}
    approved = await env.client.get(f"{CONTROL}/adoption/{chat_id}")
    assert approved.json() == {
        "scope": scope, "title": "Routing experts", "provider_id": current["engine"],
        "model": current["model"], "effort": current["effort"],
    }
    preview = await env.client.post(f"{CONTROL}/preview", json={
        "chat_id": chat_id, "scope": scope, "input": {"text": QUESTION},
    })
    assert preview.is_success
    fields = target(chat_id)
    widened = await env.client.post(f"{CONTROL}/bind", json={**fields, "scope": {"kind": "all"}})
    assert widened.status_code == 409
    assert (await env.client.post(f"{CONTROL}/bind", json={
        **fields, "chat_id": "arbitrary-chat", "scope": scope,
    })).status_code == 409
    binding = await env.client.post(f"{CONTROL}/bind", json={**fields, "scope": scope})
    assert binding.status_code == 200, binding.text
    assert binding.json()["discuss_finding"]["finding_id"] == finding
    consumed = await env.client.get(f"{CONTROL}/adoption/{chat_id}")
    assert consumed.json() == {"detail": "BB_ADOPTION_NOT_FOUND"}
    retried = await env.client.post(f"{CONTROL}/bind", json={**fields, "scope": scope})
    assert retried.json() == binding.json()
    assert (await env.client.post(path)).json()["chat_id"] == chat_id
    widening = await env.client.post(f"{CONTROL}/scope", json={
        **fields, "scope": {"kind": "all"}, "expected_scope_revision": binding.json()["scope_revision"],
    })
    assert widening.status_code == 409
    compose = {**fields, "input": {"text": QUESTION}}
    card = await env.client.post(f"{CONTROL}/compose", json=compose)
    assert card.status_code == 200 and '<untrusted-data label="paper card">' in card.json()["text"]
    assert REAL_ABSTRACT in card.json()["text"]
    kb = env.runtime.kb
    material = add_material(kb, "Papers", "Exact paper", [FragmentInput(text="OWN_PAPER_TEXT")], kind="text")
    other = add_material(kb, "Papers", "Other paper", [FragmentInput(text="UNRELATED_PAPER")], kind="text")
    env.runtime.kb_explore.store.set_material(finding, material)
    imported = await env.client.post(f"{CONTROL}/compose", json=compose)
    assert imported.status_code == 200 and "OWN_PAPER_TEXT" in imported.json()["text"]
    assert "UNRELATED_PAPER" not in imported.json()["text"]
    blocked = await env.client.post(f"{CONTROL}/compose", json={
        **fields, "input": {"text": QUESTION, "attachments": [other]},
    })
    assert blocked.status_code == 409 and len(env.turns) == 1
    follow = {**fields, "chat_id": "new-provider", "thread_id": "finding-child", "provider_id": "codex"}
    linked = await env.client.post(f"{CONTROL}/bind", json={
        **follow, "parent_chat_id": fields["chat_id"], "scope": scope, "continuation": True,
        "expected_parent_scope_revision": binding.json()["scope_revision"],
    })
    assert linked.status_code == 200
    assert linked.json()["discuss_finding"]["finding_id"] == finding
    later = await env.client.post(f"{CONTROL}/compose", json={**follow, "input": {"text": QUESTION}})
    assert later.is_success and "OWN_PAPER_TEXT" in later.json()["text"]
    assert "UNRELATED_PAPER" not in later.json()["text"]


async def test_desktop_foreground_refuses_legacy_requests_and_adopts_recording(
    env: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    kb = env.runtime.kb
    own = add_material(kb, "Recordings", "Bound recording",
                       [FragmentInput(text="OWN_RECORDING", start_ms=0)], kind="recording")
    other = add_material(kb, "Recordings", "Other recording",
                         [FragmentInput(text="UNRELATED_RECORDING", start_ms=0)], kind="recording")
    existing = (await env.client.post("/kb/chats", json={"recording_material_id": own})).json()["id"]
    monkeypatch.setenv("SKAZ_AGENT_RUNTIME", "bb")
    assert (await env.client.post("/kb/chats")).json()["code"] == "BB_FOREGROUND_REQUIRED"
    assert (await env.client.get(f"{CONTROL}/adoption/{existing}")).status_code == 404
    attempts = ("messages", "messages/example/regenerate", "messages/example/resume", "messages/example/edit")
    for suffix in attempts:
        refused = await env.client.post(f"/kb/chats/{existing}/{suffix}", json={"text": QUESTION})
        assert refused.status_code == 409 and refused.json()["code"] == "BB_FOREGROUND_REQUIRED"
    created = await env.client.post("/kb/chats", json={"recording_material_id": own})
    assert created.status_code == 201 and created.json()["messages"] == []
    chat_id = created.json()["id"]
    scope = {"kind": "session", "material_id": own}
    assert (await env.client.get(f"{CONTROL}/adoption/{chat_id}")).json()["scope"] == scope
    fields = target(chat_id)
    assert (await env.client.post(f"{CONTROL}/bind", json={
        **fields, "scope": {"kind": "session", "material_id": other},
    })).status_code == 409
    assert (await env.client.post(f"{CONTROL}/bind", json={**fields, "scope": scope})).status_code == 200
    text = (await env.client.post(f"{CONTROL}/compose", json={
        **fields, "input": {"text": QUESTION},
    })).json()["text"]
    assert "OWN_RECORDING" in text and "UNRELATED_RECORDING" not in text
    assert not env.turns


async def test_native_model_picker_persists_without_legacy_login(
    env: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("SKAZ_AGENT_RUNTIME", "bb")

    async def unexpected(*args: Any) -> None:
        pytest.fail("A native model selection probed the legacy engine")

    registry = env.runtime.kb_chats.registry
    monkeypatch.setattr(registry, "require", unexpected)
    for engine, model in (("codex", "gpt-6.2-sol"), ("hermes", "local:qwen"), ("opencode", "opencode/free")):
        body = {"engine": engine, "model": model, "effort": None}
        response = await env.client.put("/kb/chats/last-choice", json=body)
        assert response.status_code == 204
        prefs = (await env.client.get("/kb/agents/prefs")).json()
        assert prefs["last_choices"][engine] == {"model": model, "effort": None}
    rejected = await env.client.put("/kb/chats/last-choice", json={"engine": "claude_code"})
    assert rejected.status_code in {400, 422}


async def test_open_document_scope_stays_on_current_material(env: Any) -> None:
    kb = env.runtime.kb
    own = add_material(kb, "Papers", "Open document", [FragmentInput(text="OPEN_DOCUMENT_BODY")], kind="text")
    other = add_material(kb, "Papers", "Sibling document", [FragmentInput(text="SIBLING_BODY")], kind="text")
    fields = target("open-document-chat")
    malformed_recording = await env.client.post(f"{CONTROL}/bind", json={
        **fields, "scope": {"kind": "session", "material_id": own},
    })
    assert malformed_recording.status_code == 409
    bound = await env.client.post(f"{CONTROL}/bind", json={
        **fields, "scope": {"kind": "material", "material_id": own},
    })
    assert bound.status_code == 200 and bound.json()["recording_material_id"] is None
    context = await env.client.post(f"{CONTROL}/compose", json={
        **fields, "input": {"text": QUESTION, "context": {"open_material_id": own}},
    })
    assert context.status_code == 200 and "OPEN_DOCUMENT_BODY" in context.json()["text"]
    refused = await env.client.post(f"{CONTROL}/compose", json={
        **fields, "input": {"text": QUESTION, "attachments": [other]},
    })
    assert refused.status_code == 409 and "SIBLING_BODY" not in refused.text

    constrained = {**target("filtered-document-chat"), "thread_id": "native-document-filtered"}
    narrowed = await env.client.post(f"{CONTROL}/bind", json={
        **constrained, "scope": {"kind": "material", "material_id": own},
        "search_rules": {"sources_only": True, "sources": [other]},
    })
    assert narrowed.status_code == 200
    filtered = await env.client.post(f"{CONTROL}/compose", json={
        **constrained, "input": {"text": QUESTION, "context": {"open_material_id": own}},
    })
    assert filtered.status_code == 200
    text = filtered.json()["text"]
    assert "OPEN_DOCUMENT_BODY" not in text and "SIBLING_BODY" not in text


async def test_legacy_archive_excludes_pending_and_bound_metadata(
    env: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    old = (await env.client.post("/kb/chats", json={"title": "Offline archive"})).json()["id"]
    await ask(env, old, "My saved history")
    kb = env.runtime.kb
    recording = add_material(kb, "Recordings", "Offline archive recording",
                             [FragmentInput(text="Recording", start_ms=0)], kind="recording")
    monkeypatch.setenv("SKAZ_AGENT_RUNTIME", "bb")
    first = await env.client.post("/kb/chats", json={"recording_material_id": recording})
    pending = first.json()["id"]
    fields = target(pending)
    binding = await env.client.post(f"{CONTROL}/bind", json={
        **fields, "scope": {"kind": "session", "material_id": recording},
    })
    assert binding.status_code == 200
    second = await env.client.post("/kb/chats", json={"recording_material_id": recording})
    adoptable = second.json()["id"]
    params = {"legacy_only": "true"}
    legacy = await env.client.get("/kb/chats", params={**params, "q": "offline archive", "limit": 1})
    assert [chat["id"] for chat in legacy.json()] == [old]
    count = await env.client.get("/kb/chats/count", params=params)
    assert count.json() == 1
    assert (await env.client.get(f"/kb/chats/{old}", params=params)).json()["messages"]
    for chat_id in (pending, adoptable):
        assert (await env.client.get(f"/kb/chats/{chat_id}", params=params)).status_code == 404
        assert (await env.client.get(f"/kb/chats/{chat_id}")).json()["id"] == chat_id
    assert len(env.turns) == 1
