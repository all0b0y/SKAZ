"""Exercise SKAZ's private approval boundary through the actual HTTP and MCP routes."""
from __future__ import annotations

import asyncio
import json
import re
from base64 import b64decode
from dataclasses import replace
from pathlib import Path
from typing import Any

import httpx
import pytest

from skaz.knowledge.agents.web import WebLink
from skaz.knowledge.markdown.page import Block, PageDocument, PageMeta
from skaz.knowledge.markdown.source import FragmentInput, Origin
from skaz.knowledge.mcp.bb_capabilities import _web
from skaz.knowledge.permissions.web_search import WebSearchRecord

from .test_bb_chat_mcp import CONTROL, MAIN, _binding, _control, _mcp, _tuple, client  # noqa: F401


def test_bb_web_note_projects_only_the_recorded_links_and_grant() -> None:
    record = WebSearchRecord(
        id="web", chat_id="chat", message_id="message", run_id="run", engine="codex",
        query="FSRS", allowed_domains=(), blocked_domains=(), status="allowed", auto=True, reason=None,
        links=(WebLink("Guide", "https://example.org/guide"),),
        created_at="2026-12-14T12:30:01Z", decided_at="2026-12-14T12:30:02Z", execution="done",
        call_id="web-call-1",
    )
    row = _web(record, live=False)
    assert row["auto"] is True and row["effect"] == "applied"
    assert row["webSearch"] == {
        "query": "FSRS", "engine": "codex", "searcher": None, "science": False, "browser": False,
        "links": [{"title": "Guide", "url": "https://example.org/guide"}],
        "requestedAt": record.created_at, "decidedAt": record.decided_at, "callId": "web-call-1",
    }
    for value in ("skaz:science:web", "skaz:browser:web", "not an identifier"):
        projected = _web(replace(record, call_id=value), live=False)["webSearch"]
        assert isinstance(projected, dict) and "callId" not in projected


async def _pending(http: httpx.AsyncClient, product: str, kind: str) -> dict[str, Any]:
    async with asyncio.timeout(4):
        while True:
            response = await http.get(product, headers=MAIN)
            assert response.status_code == 200, response.text
            for record in response.json()["interactions"]:
                if record["kind"] == kind and record["status"] == "pending":
                    return dict(record)
            await asyncio.sleep(0.01)


async def _activate(http: httpx.AsyncClient, label: str) -> tuple[dict[str, str], str, str]:
    fields = _tuple(f"chat-{label}", f"thread-{label}")
    await _binding(http, fields, {"kind": "all"})
    active = await _control(http, "activate", {**fields, "request_id": f"request-{label}"})
    assert active.status_code == 200, active.text
    return fields, active.json()["grant"], f"{CONTROL}/product/{fields['chat_id']}"


async def test_bb_wiki_product_gate_and_undo(client: httpx.AsyncClient, kb_app: Any) -> None:  # noqa: F811
    fields, token, product = await _activate(client, "wiki")
    _, _, other_product = await _activate(client, "other-wiki")
    assert (await client.get(product)).status_code == 401
    updates = f"{product}/changes"
    assert (await client.get(updates)).status_code == 401
    start = (await client.get(updates, headers=MAIN)).json()
    assert start == {"cursor": start["cursor"], "changed": True}
    assert start["cursor"] > 0
    args = {"title": "Verified wiki review", "kind": "concept", "blocks": [{"text": "A sample explanation."}]}
    task = asyncio.create_task(_mcp(client, token, fields["thread_id"], "tools/call", {
        "name": "skaz_wiki_create_page", "arguments": args,
    }))
    try:
        poll = client.get(updates, params={"after": start["cursor"]}, headers=MAIN)
        update = (await asyncio.wait_for(poll, 4)).json()
        assert update == {"cursor": update["cursor"], "changed": True}
        assert update["cursor"] > start["cursor"]
        record = await _pending(client, product, "wiki_edit")
        record_id = record["id"]
        assert "A sample explanation." in record["detail"]
        assert record["wiki"] == {
            "action": "create", "newTitle": None, "linkingPages": 0, "more": 0,
            "changes": [{"op": "add", "before": None, "after": "A sample explanation.",
                         "citations_before": 0, "citations_after": 0}],
        }
        assert record["effect"] is None
        assert (await client.post(f"{other_product}/{record_id}/decide", headers=MAIN, json={
            "decision": "allow",
        })).status_code == 404
        assert (await client.post(f"/kb/permissions/{record_id}/decide", headers=MAIN, json={
            "decision": "allow",
        })).status_code == 404
        assert (await client.post(f"{product}/{record_id}/decide", headers=MAIN, json={
            "decision": "allow",
        })).status_code == 204
        response = await asyncio.wait_for(task, 4)
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
    data = json.loads(response.json()["result"]["content"][0]["text"])
    assert data["status"] == "applied"
    runtime = kb_app.state.runtime
    assert runtime.kb.page_repo.get(data["page_id"]) is not None
    row = (await client.get(product, headers=MAIN)).json()["interactions"][0]
    assert (row["status"], row["effect"], row["undoable"]) == ("allowed", "applied", True)
    assert (await client.post(f"{product}/{record_id}/undo", headers=MAIN)).status_code == 204
    assert runtime.kb.page_repo.get(data["page_id"]) is None


async def _change_plan(http: httpx.AsyncClient, fields: dict[str, str]) -> None:
    text = ('[SKAZ plan changes]\nRemove step 2 "Compare the examples"\n'
            'Please update the plan with your planning tool and follow the revised steps.')
    response = await _control(http, "compose", {
        **fields, "request_id": "edit-plan", "plan_change": True, "input": {"text": text},
    })
    assert response.status_code == 200, response.text
    assert response.json()["text"].endswith("</reply_check>")


async def test_bb_me_confirmed_text_and_undo(client: httpx.AsyncClient, kb_app: Any) -> None:  # noqa: F811
    fields, token, product = await _activate(client, "me")
    declaration = "Always use short answers."
    runtime = kb_app.state.runtime
    graph = runtime.kb_me_graph
    assert graph is not None

    async def compose(request_id: str, text: str) -> str:
        body = {**fields, "request_id": request_id, "input": {"text": text}}
        prepared = await _control(client, "compose", body)
        assert prepared.status_code == 200, prepared.text
        activation = await _control(client, "activate", {
            **fields, "request_id": "request-me", "dispatch_message_id": request_id,
        })
        assert activation.status_code == 200
        return str(prepared.json()["text"])

    def stored() -> bool:
        versions = graph.open().entries.values()
        return any(rows[-1].text == declaration and not rows[-1].deleted for rows in versions)

    # Words someone else said are refused before any approval is asked.
    reported = 'The lecturer said, "Always use short answers."'
    assert "consent_ref" not in await compose("reported-1", reported)
    refused = await _mcp(client, token, fields["thread_id"], "tools/call", {
        "name": "skaz_me_edit", "arguments": {"text": reported, "kind": "instruction"}})
    assert refused.json()["result"]["isError"] is True
    assert not (await client.get(product, headers=MAIN)).json()["interactions"]

    composed = await compose("authored-1", declaration)
    assert "consent_ref" not in composed and "<skaz_me_turn>" not in composed
    # A plan edit in the same turn must leave the original words available for confirmation.
    await _change_plan(client, fields)
    query = {"name": "skaz_me_edit", "arguments": {"text": declaration, "kind": "instruction"}}
    task = asyncio.create_task(_mcp(client, token, fields["thread_id"], "tools/call", query))
    try:
        pending = await _pending(client, product, "me_edit")
        record_id = pending["id"]
        assert pending["detail"] == declaration and pending["decisions"] == ["allow", "deny"]
        assert declaration not in json.dumps(runtime.kb_permissions.get(record_id).preview)
        assert not stored()
        assert (await client.post(f"{product}/{record_id}/decide", headers=MAIN, json={
            "decision": "allow_chat",
        })).status_code == 409
        assert (await client.post(f"{product}/{record_id}/decide", headers=MAIN, json={
            "decision": "allow", "memoryScope": "all_chats",
        })).status_code == 204
        response = await asyncio.wait_for(task, 4)
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
    assert json.loads(response.json()["result"]["content"][0]["text"])["status"] == "saved"
    assert stored()
    replay = await _mcp(client, token, fields["thread_id"], "tools/call", query)
    assert replay.json()["result"]["isError"] is True

    # Every later turn carries Me, before the delivery check, which stays last.
    later = await compose("authored-2", "Why do seasons change?")
    assert "<skaz_me_turn>" in later and declaration in later
    assert later.index("<skaz_me_turn>") < later.index("<reply_check>") and later.endswith("</reply_check>")

    assert (await client.post(f"{product}/{record_id}/undo", headers=MAIN)).status_code == 204
    assert not stored()
    assert "<skaz_me_turn>" not in await compose("authored-3", "Why does ice float?")


async def test_bb_answer_blocks_and_saved_answer_page(client: httpx.AsyncClient) -> None:  # noqa: F811
    fields, _, _ = await _activate(client, "projection")
    text = 'Summary.\n```skaz-block\n{"type":"steps","steps":[{"title":"Check","basis":"agent"}]}\n```\n'
    request = {**fields, "answers": [{"id": "answer-1", "text": text}]}
    first = await _control(client, "project-answer-parts", request)
    assert first.status_code == 200, first.text
    [answer] = first.json()["answers"]
    assert answer["savedPageId"] is None
    part = next(part for part in answer["parts"] if part["type"] == "answer_block")
    assert part["state"] == "ready", part
    assert part["block"]["steps"][0]["title"] == "Check"
    saved = await _control(client, "save-answer", {
        **fields, "message_id": "answer-1", "messages": [
            {"message_id": "question-1", "text": "Show what to do", "role": "user"},
            {"message_id": "answer-1", "text": text, "role": "assistant", "reply_to": "question-1"},
        ],
    })
    assert saved.status_code == 200, saved.text
    restored = await _control(client, "project-answer-parts", request)
    assert restored.json()["answers"][0]["savedPageId"] == saved.json()["id"]
    wrong = await _control(client, "project-answer-parts", {**request, "thread_id": "another-thread"})
    assert wrong.status_code == 409


async def test_workspace_artifact_reader(client: httpx.AsyncClient, tmp_path: Path) -> None:  # noqa: F811
    fields, _, _ = await _activate(client, "result")
    workspace = tmp_path / "Agent Workspace"
    workspace.mkdir()
    (workspace / "result.txt").write_text("Workspace artifact", encoding="utf-8")
    request = {**fields, "workspace": str(workspace), "relative_path": "result.txt"}
    route = "artifacts/read"
    assert (await client.post(f"{CONTROL}/{route}", json=request)).status_code == 401
    read = await _control(client, route, request)
    assert read.status_code == 200, read.text
    receipt = read.json()
    assert b64decode(receipt["data"]) == b"Workspace artifact" and receipt["size"] == 18
    (workspace / "link").symlink_to(tmp_path)
    wrong = await _control(client, route, {**request, "relative_path": "link/Agent Workspace/result.txt"})
    assert wrong.status_code == 422
    assert (await _control(client, route, {**request, "relative_path": "../result.txt"})).status_code == 422
    assert (await _control(client, route, {**request, "thread_id": "thread-other"})).status_code == 409


async def test_bb_visual_intent_requires_explicit_text_only(client: httpx.AsyncClient, kb_app: Any) -> None:  # noqa: F811
    fields, _, _ = await _activate(client, "video")
    kb = kb_app.state.runtime.kb
    root = kb.create_folder("Test video sources")
    material = kb.create_material(root.id, "Video transcript", "video_link", [
        FragmentInput(text="The prepared transcript describes a demonstration.", start_ms=0, end_ms=1000),
    ]).manifest.id
    given = {
        "text": "Look at the video frame at 0:01",
        "context": {"open_material_id": material},
    }
    unsupported = await _control(client, "compose", {**fields, "input": given})
    assert unsupported.status_code == 409 and unsupported.json()["detail"] == "BB_VISUAL_UNAVAILABLE"
    approved = await _control(client, "compose", {**fields, "input": {**given, "text_only": True}})
    assert approved.status_code == 200 and "The user chose text-only" in approved.json()["text"]


@pytest.mark.parametrize(("kind", "decision"), [("block", "allow"), ("text", "allow"), ("text", "deny")])
async def test_bb_wiki_fix_uses_selected_page(
    client: httpx.AsyncClient, kb_app: Any, kind: str, decision: str,  # noqa: F811
) -> None:
    fields, token, product = await _activate(client, "fix")
    kb = kb_app.state.runtime.kb
    create = asyncio.create_task(_mcp(client, token, fields["thread_id"], "tools/call", {
        "name": "skaz_wiki_create_page", "arguments": {
            "title": "Review this concept", "kind": "concept",
            "blocks": [{"text": "Original test paragraph."}],
        },
    }))
    proposed = await _pending(client, product, "wiki_edit")
    assert (await client.post(f"{product}/{proposed['id']}/decide", headers=MAIN, json={
        "decision": "allow",
    })).status_code == 204
    written = await asyncio.wait_for(create, 4)
    page_id = json.loads(written.json()["result"]["content"][0]["text"])["page_id"]
    block_id = kb.page_repo.blocks(page_id)[0].block_id
    text = "```skaz-block\n" + json.dumps({
        "type": "steps", "steps": [{"title": "Original source", "cite": f"p:{page_id}"}],
    }) + "\n```\n"
    display = (await _control(client, "project-answer-parts", {
        **fields, "answers": [{"id": "answer-1", "text": text}],
    })).json()["answers"][0]["parts"][0]
    selected = {
        "message_id": "answer-1", "block_id": display["id"], "kind": "block", "intent": "wrong",
        "items": [{"id": display["block"]["steps"][0]["id"], "label": "Original source"}],
    }
    if kind == "text":
        text = f"Another claim without a citation.\n\nOriginal **test** paragraph. ⟦p:{page_id}#{block_id}⟧"
        selected = {
            "kind": "text", "message_id": "answer-1", "text": "Original test paragraph", "intent": "wrong",
        }
    compose_request = {**fields, "request_id": "mark-wrong", "input": {
        "text": "Recheck the selected item.", "selection": selected,
    }, "answer": {"message_id": "answer-1", "text": text}}
    other_intent = await _control(client, "compose", {
        **compose_request, "input": {"text": "Explain this.", "selection": {**selected, "intent": "explain"}},
    })
    assert other_intent.status_code == 200, other_intent.text
    assert "review_ref" not in other_intent.json()["text"]
    prepared = await _control(client, "compose", compose_request)
    assert prepared.status_code == 200, prepared.text
    ref = re.search(r'review_ref="([A-Za-z0-9_-]{32})"', prepared.json()["text"])
    assert ref is not None
    await _change_plan(client, fields)
    fix_task = asyncio.create_task(_mcp(client, token, fields["thread_id"], "tools/call", {
        "name": "skaz_wiki_propose_fix", "arguments": {"review_ref": ref[1],
            "page_id": page_id, "block_id": block_id, "wrong": "Original test paragraph.",
            "text": "Corrected test paragraph.", "reason": "The wording was inaccurate.",
        },
    }))
    try:
        review = await _pending(client, product, "wiki_edit")
        assert review["wikiFix"]["before"] == "Original test paragraph."
        assert review["wikiFix"]["after"] == "Corrected test paragraph."
        assert review["decisions"] == ["allow", "deny"]
        assert (await client.post(f"{product}/{review['id']}/decide", headers=MAIN, json={
            "decision": decision,
        })).status_code == 204
        fixed = await asyncio.wait_for(fix_task, 4)
    finally:
        if not fix_task.done():
            fix_task.cancel()
            await asyncio.gather(fix_task, return_exceptions=True)
    result = json.loads(fixed.json()["result"]["content"][0]["text"])
    assert result["status"] == ("applied" if decision == "allow" else "denied")
    record = kb.page_repo.get(page_id)
    assert record is not None
    source = (kb.library_root / record.rel_path).read_text(encoding="utf-8")
    if decision == "allow":
        assert "Corrected test paragraph." in source and "Original test paragraph." not in source
    else:
        assert "Original test paragraph." in source and "Corrected test paragraph." not in source


async def test_packaged_bb_visual_preflight_does_not_probe_legacy(
    client: httpx.AsyncClient, kb_app: Any, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    fields, _, _ = await _activate(client, "preflight")
    kb = kb_app.state.runtime.kb
    folder = kb.create_folder("Strictly scoped source")
    video = kb.create_material(folder.id, "Video transcript", "video_link", [
        FragmentInput(text="Visible transcript.", start_ms=0, end_ms=1000),
    ], origin=Origin(type="url", url="https://www.youtube.com/watch?v=abcdefghijk")).manifest.id
    binding = (await client.get(f"{CONTROL}/bindings/{fields['chat_id']}", headers=MAIN)).json()
    restricted = await _control(client, "scope", {
        **fields, "expected_scope_revision": binding["scope_revision"],
        "scope": {"kind": "material", "material_id": video},
    })
    assert restricted.status_code == 200, restricted.text

    def legacy_unavailable() -> None:
        raise AssertionError("BB visual preflight touched the legacy agent registry.")

    monkeypatch.setenv("SKAZ_AGENT_RUNTIME", "bb")
    monkeypatch.setattr(kb_app.state.runtime.kb_chats, "_agents", legacy_unavailable)
    url = "/kb/chats/visual-preflight"
    plain = {"engine": "opencode", "text": "Summarize the transcript", "context": {"open_material_id": video}}
    for request in (plain, {**plain, "chat_id": fields["chat_id"]}):
        response = await client.post(url, headers=MAIN, json=request)
        assert response.status_code == 200, response.text
        assert response.json()["requires_visual"] is False
    visual = await client.post(url, headers=MAIN, json={
        **plain, "chat_id": fields["chat_id"], "text": "Look at the video frame at 0:01",
    })
    result = visual.json()
    assert visual.status_code == 200, result
    assert result["requires_visual"] is True and result["supported"] is False
    assert result["text_only_available"] and result["draft_preserved"]
    removed_source = kb.create_material(folder.id, "Previously transcribed video", "video_link", [
        FragmentInput(text="The user's transcript is still readable.", start_ms=0, end_ms=1000),
    ]).manifest.id
    former_video = await client.post(url, headers=MAIN, json={
        **plain, "text": "Look at the video frame at 0:01", "context": {"open_material_id": removed_source},
    })
    assert former_video.status_code == 200, former_video.text
    missing = former_video.json()
    assert missing["requires_visual"] and not missing["supported"] and missing["text_only_available"]


async def test_bb_selection_uses_only_the_citations_of_the_checked_words(
    client: httpx.AsyncClient, kb_app: Any,  # noqa: F811
) -> None:
    fields, _, _ = await _activate(client, "passage")
    kb = kb_app.state.runtime.kb
    folder = kb.create_folder("Science")
    material = kb.create_material(folder.id, "Course slides", "pdf", [
        FragmentInput("Introduction.", page=1), FragmentInput("Two groups.", page=4),
    ]).manifest.id
    kb.create_page(PageDocument(
        PageMeta("pg-facts", "concept", title="Facts", language="en", folders=(folder.id,)),
        [Block.create("c-first", "explanation", "One group.")],
    ))
    text = (
        f"Uncited sentence.\n\nA slide shows **two** groups. ⟦m:{material}:2⟧ "
        "A claim on the page. ⟦p:pg-facts#c-first⟧\n\n"
        "Only a page link. ⟦p:pg-facts⟧\n\nA duplicate.\n\nA duplicate. ⟦p:pg-facts#c-first⟧"
    )

    async def compose(words: str, **change: Any) -> httpx.Response:
        selection = {"kind": "text", "message_id": "bb-turn:one", "text": words, "intent": "wrong", **change}
        return await _control(client, "compose", {
            **fields, "request_id": "question", "input": {"text": "Check it.", "selection": selection},
            "answer": {"message_id": "bb-turn:one", "text": text},
        })

    for invalid in [
        await compose("Missing words"), await compose("A duplicate"),
        await compose("A claim", message_id="bb-turn:other"),
        await compose("A claim", sources=["p:pg-facts#c-first"]),
    ]:
        assert invalid.status_code == 422
    for words in ("Uncited sentence", "Only a page link"):
        reply = await compose(words)
        assert reply.status_code == 200 and "review_ref" not in reply.json()["text"]
    slide = (await compose("slide shows two groups")).json()["text"]
    assert f"m:{material}:2" in slide and "pg-facts" not in slide and "review_ref" not in slide
    page = (await compose("A claim on the page")).json()["text"]
    assert "p:pg-facts#c-first" in page and "review_ref=" in page and material not in page
    assert page.index("<untrusted-data") < page.index("A claim on the page") < page.index("</untrusted-data>")
