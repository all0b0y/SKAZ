"""Browser-facing behaviour of the r052 contracts."""

from __future__ import annotations

import asyncio
from typing import Any

import httpx

from skaz.knowledge.corrections.model import CorrectionEntry, CorrectionsFile
from skaz.knowledge.markdown.page import Block, Cite, PageDocument, PageMeta
from skaz.knowledge.markdown.source import FragmentInput

from .ingest_support import PatternDetector, ScriptedWiki, block, cite, notes


def _routes(kb_app: Any, *routes: str) -> None:
    """A rejection only counts once the route exists: a missing route answers 404 too."""
    paths = kb_app.openapi()["paths"]
    missing = [
        r
        for r in routes
        if r.split(" ", 1)[1] not in paths or r.split(" ", 1)[0].lower() not in paths[r.split(" ", 1)[1]]
    ]
    assert missing == []


async def _video(kb_app: Any, kb_client: httpx.AsyncClient) -> tuple[str, list[dict[str, Any]]]:
    await kb_client.post("/kb/library", json={})
    kb = kb_app.state.runtime.kb
    folder = kb.create_folder("Course")
    material = kb.create_material(
        folder.id,
        "Lecture 3",
        "video",
        [
            FragmentInput(
                text="Here: recall after twelve hours awake.", start_ms=0, end_ms=30_000, speaker="1"
            ),
            FragmentInput(
                text="And after twelve hours that include a night.",
                start_ms=30_000,
                end_ms=60_000,
                speaker="1",
            ),
        ],
        languages=("en",),
    )
    material_id = material.manifest.id
    detail = (await kb_client.get(f"/kb/materials/{material_id}")).json()
    return material_id, detail["fragments"]


async def test_annotations_round_trip(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    """[feature:reader.annotate] [gap:G01]"""
    material_id, fragments = await _video(kb_app, kb_client)
    base = f"/kb/materials/{material_id}/annotations"
    anchor = {"fragment_id": fragments[0]["id"], "start": 6, "end": 12, "quote": "recall", "page": None}
    created = await kb_client.post(base, json={"anchor": anchor, "style": "highlight", "color": "green"})
    assert created.status_code == 201
    mark = created.json()
    assert (await kb_client.get(base)).json()["annotations"] == [mark]
    changed = (
        await kb_client.patch(f"{base}/{mark['id']}", json={"color": "rose", "comment": "key line"})
    ).json()
    assert (changed["color"], changed["comment"], changed["anchor"]) == ("rose", "key line", anchor)
    cleared = await kb_client.patch(f"{base}/{mark['id']}", json={"style": "underline", "comment": None})
    assert cleared.json()["comment"] is None and cleared.json()["color"] == "rose"
    assert (await kb_client.patch(f"{base}/{mark['id']}", json={"color": None})).status_code == 422
    assert (await kb_client.delete(f"{base}/{mark['id']}")).json()["id"] == mark["id"]
    assert (await kb_client.get(base)).json()["annotations"] == []
    wrong = {**anchor, "quote": "not in the text"}
    assert (
        await kb_client.post(base, json={"anchor": wrong, "style": "highlight", "color": "green"})
    ).status_code == 422
    assert (await kb_client.get("/kb/materials/mat-missing/annotations")).status_code == 404


async def test_moments_keep_only_the_record(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    material_id, _ = await _video(kb_app, kb_client)
    base = f"/kb/materials/{material_id}/clips"
    moment = {"kind": "moment", "start_ms": 25_000, "end_ms": 55_000}
    created = await kb_client.post(
        base, json={"target": moment, "title": "Awake vs a night", "keep_still": True}
    )
    assert created.status_code == 201
    clip = created.json()
    # No source picture exists for this material, so asking for a still must not invent one.
    assert clip["still_frame_id"] is None
    assert "twelve hours" in (clip["text"] or "")
    assert [c["id"] for c in (await kb_client.get(base)).json()["clips"]] == [clip["id"]]
    backwards = {"kind": "moment", "start_ms": 9_000, "end_ms": 3_000}
    assert (await kb_client.post(base, json={"target": backwards, "title": "x"})).status_code == 422
    outside = {"kind": "area", "page": None, "slide": None, "rect": {"x": 0.5, "y": 0.5, "w": 0.8, "h": 0.2}}
    assert (await kb_client.post(base, json={"target": outside, "title": "x"})).status_code == 422
    assert (await kb_client.delete(f"{base}/{clip['id']}")).status_code == 200
    assert (await kb_client.get(base)).json()["clips"] == []


async def test_playback_never_copies_the_video(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    material_id, _ = await _video(kb_app, kb_client)
    _routes(kb_app, "GET /kb/materials/{material_id}/playback", "PUT /kb/materials/{material_id}/file")
    playback = (await kb_client.get(f"/kb/materials/{material_id}/playback")).json()
    assert playback["kind"] in {"embed", "file", "none"}
    assert playback["kind"] == "none" and playback["url"] is None
    missing = await kb_client.put(
        f"/kb/materials/{material_id}/file", json={"path": "/nowhere/lecture-5.mp4"}
    )
    assert missing.status_code in {404, 422}


async def test_pages_and_slides_only_for_documents_that_have_them(
    kb_app: Any, kb_client: httpx.AsyncClient
) -> None:
    _routes(kb_app, "GET /kb/materials/{material_id}/pages/{page}", "GET /kb/materials/{material_id}/slides")
    material_id, _ = await _video(kb_app, kb_client)
    assert (await kb_client.get(f"/kb/materials/{material_id}/pages/1")).status_code in {404, 422}
    assert (await kb_client.get(f"/kb/materials/{material_id}/slides")).status_code in {404, 422}


async def test_text_regions_answer_for_any_material(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    material_id, _ = await _video(kb_app, kb_client)
    found = (await kb_client.get(f"/kb/materials/{material_id}/text-regions")).json()
    assert found["regions"] == []
    assert (await kb_client.get(f"/kb/materials/{material_id}/text-regions?page=0")).status_code == 422


async def test_figures_answer_for_any_material(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    material_id, _ = await _video(kb_app, kb_client)
    assert (await kb_client.get(f"/kb/materials/{material_id}/figures")).json() == {"figures": []}
    assert (await kb_client.post(f"/kb/materials/{material_id}/figures/fig-missing/read")).status_code == 404


async def test_page_history_records_who_changed_what(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    material_id, _ = await _video(kb_app, kb_client)
    kb = kb_app.state.runtime.kb
    kb.create_page(
        PageDocument(
            meta=PageMeta(
                skaz_id="pg-h",
                kind="concept",
                title="Sleep and memory",
                language="en",
                folders=(),
                sources=(material_id,),
            ),
            parts=[Block.create("c-1", "from_source", "Sleep helps recall.", cites=(Cite(material_id, 1),))],
        )
    )
    note = await kb_client.post("/kb/wiki/pages/pg-h/blocks", json={"text": "Check the 2015 replication."})
    assert note.status_code in {200, 201}
    versions = (await kb_client.get("/kb/wiki/pages/pg-h/history")).json()["versions"]
    assert len(versions) >= 2 and versions[0]["by"] == "user"
    assert any("2015 replication" in line for line in versions[0]["added"])
    first = min(v["version"] for v in versions)
    restored = (await kb_client.post(f"/kb/wiki/pages/pg-h/history/{first}/restore")).json()
    assert all(block["kind"] != "user_note" for block in restored["blocks"])


async def test_deck_requests_are_checked_before_any_agent_runs(
    kb_app: Any, kb_client: httpx.AsyncClient
) -> None:
    material_id, _ = await _video(kb_app, kb_client)
    _routes(kb_app, "POST /kb/study/decks/preview", "POST /kb/study/decks")
    assert (
        await kb_client.post("/kb/study/decks/preview", json={"sources": [], "count": 10, "kind": "qa"})
    ).status_code == 422
    assert (
        await kb_client.post("/kb/study/decks", json={"sources": [material_id], "count": 0, "kind": "qa"})
    ).status_code == 422
    for url in ("/kb/study/decks/preview", "/kb/study/decks"):
        for invalid in (0, -1, 61):
            assert (await kb_client.post(
                url, json={"sources": [material_id], "count": invalid, "kind": "qa"}
            )).status_code == 422
        assert (await kb_client.post(
            url, json={"sources": [material_id], "count": None, "kind": "qa"}
        )).status_code != 422
    await kb_app.state.runtime.kb_wiki.jobs.idle("deck")
    assert (
        await kb_client.post("/kb/study/decks", json={"sources": ["mat-missing"], "count": 5, "kind": "qa"})
    ).status_code in {404, 422}


async def test_archived_chats_leave_the_list_and_come_back(kb_client: httpx.AsyncClient) -> None:
    await kb_client.post("/kb/library", json={})
    chat = (await kb_client.post("/kb/chats", json={"title": "Spacing"})).json()
    assert (await kb_client.post(f"/kb/chats/{chat['id']}/archive")).status_code == 200
    assert chat["id"] not in [c["id"] for c in (await kb_client.get("/kb/chats")).json()]
    assert [c["id"] for c in (await kb_client.get("/kb/chats/archived")).json()["chats"]] == [chat["id"]]
    assert (await kb_client.get("/kb/chats/count")).json() == 0
    assert (await kb_client.get("/kb/chats?q=Spacing")).json()[0]["archived"] is True
    blocked = await kb_client.post(f"/kb/chats/{chat['id']}/messages", json={"text": "Continue"})
    assert blocked.status_code == 409 and blocked.json()["code"] == "ARCHIVED"
    assert (await kb_client.post(f"/kb/chats/{chat['id']}/restore")).status_code == 200
    assert (await kb_client.get("/kb/chats/count")).json() == 1
    assert (await kb_client.get("/kb/chats")).json()[0]["archived"] is False
    assert (await kb_client.post("/kb/chats/chat-missing/archive")).status_code == 404
    assert (await kb_client.get("/kb/chats/archived")).json()["chats"] == []


async def test_branching_needs_a_real_message(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    _routes(kb_app, "POST /kb/chats/{chat_id}/messages/{message_id}/branch")
    await kb_client.post("/kb/library", json={})
    chat = (await kb_client.post("/kb/chats", json={"title": "Spacing"})).json()
    assert (
        await kb_client.post(f"/kb/chats/{chat['id']}/messages/msg-missing/branch")
    ).status_code == 404


async def test_branch_keeps_only_the_prefix(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    from skaz.knowledge.chats.model import Message, MessageInput, TextPart
    from skaz.knowledge.permissions.search_rules import ChatRules, SearchRulesStore

    await kb_client.post("/kb/library", json={})
    chat = (await kb_client.post("/kb/chats", json={"title": "Spacing"})).json()
    source = chat["id"]
    repo = kb_app.state.runtime.kb_chats.repo
    kb = kb_app.state.runtime.kb
    rules = SearchRulesStore(kb.db, kb.settings)
    rules.set_chat(source, ChatRules(excluded=("mat-other",), everywhere_once=True))
    now = chat["created_at"]
    repo.add_messages([
        Message("q", source, 0, "user", "done", now, (TextPart("Why?"),), input=MessageInput("Why?")),
        Message("a", source, 0, "assistant", "done", now, (TextPart("Recall."),), reply_to="q"),
        Message("later", source, 0, "user", "done", now, (TextPart("When?"),)),
    ], {})
    before = (await kb_client.get(f"/kb/chats/{source}")).json()
    result = await kb_client.post(f"/kb/chats/{source}/messages/a/branch")
    assert result.status_code == 201
    branch = result.json()
    assert branch["id"] != source
    assert branch["branch_of"] == {"id": source, "title": "Spacing", "seq": 2}
    assert rules.chat(source).everywhere_once
    assert rules.chat(branch["id"]).excluded == ("mat-other",)
    assert not rules.chat(branch["id"]).everywhere_once
    first, second = branch["messages"]
    assert first["input"]["text"] == "Why?" and second["parts"][0]["text"] == "Recall."
    assert first["id"] != "q" and second["id"] != "a"
    assert repo.message(branch["id"], second["id"]).reply_to == first["id"]
    assert (await kb_client.get(f"/kb/chats/{source}")).json() == before
    assert (await kb_client.post(f"/kb/chats/{branch['id']}/messages/q/branch")).status_code == 404
    assert (await kb_client.delete(f"/kb/chats/{source}")).status_code == 204
    kept = (await kb_client.get(f"/kb/chats/{branch['id']}")).json()
    assert kept["branch_of"] is None and kept["messages"] == branch["messages"]


async def test_notification_rules_are_kept(kb_client: httpx.AsyncClient, kb_app: Any) -> None:
    """[feature:notifications.rules] Muting a category leaves its events visible."""
    rules = (await kb_client.get("/kb/settings/notifications")).json()["rules"]
    assert {r["kind"] for r in rules} == {"decisions", "materials_ready", "connections", "exports"}
    changed = (
        await kb_client.put("/kb/settings/notifications", json={"kind": "connections", "on": False})
    ).json()
    assert {r["kind"]: r["on"] for r in changed["rules"]}["connections"] is False
    again = (await kb_client.get("/kb/settings/notifications")).json()
    assert {r["kind"]: r["on"] for r in again["rules"]}["connections"] is False
    repo = kb_app.state.runtime.kb.notification_repo
    before = repo.counters()
    quiet = repo.add("connections_found", "Related pages")
    assert repo.counters() == before and repo.get(quiet.id)
    await kb_client.put("/kb/settings/notifications", json={"kind": "connections", "on": True})
    repo.add("connections_found", "More pages")
    assert repo.counters()[0] == before[0] + 1
    invalid = await kb_client.put("/kb/settings/notifications", json={"kind": "unknown", "on": True})
    assert invalid.status_code == 422


async def test_bookmarks_round_trip(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    """[feature:reader.bookmark] [gap:G12]"""
    material_id, fragments = await _video(kb_app, kb_client)
    base = f"/kb/materials/{material_id}/bookmarks"
    created = await kb_client.post(base, json={"page": None, "fragment_id": fragments[1]["id"]})
    assert created.status_code == 201
    mark = created.json()
    assert (await kb_client.get(base)).json()["bookmarks"] == [mark]
    assert (await kb_client.post(base, json={"page": None, "fragment_id": "frag-missing"})).status_code == 422
    assert (await kb_client.delete(f"{base}/{mark['id']}")).status_code == 200
    assert (await kb_client.get(base)).json()["bookmarks"] == []
    assert (await kb_client.delete(f"{base}/{mark['id']}")).status_code == 404
    for page in (None, -1, 1):
        assert (await kb_client.post(base, json={"page": page, "fragment_id": None})).status_code == 422
    assert (await kb_client.get("/kb/materials/missing/bookmarks")).status_code == 404


async def test_draft_can_be_discarded(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    """[feature:reader.note]"""
    mid, fragments = await _video(kb_app, kb_client)
    base = f"/kb/materials/{mid}"
    mark = {"fragment_id": fragments[0]["id"], "start": 6, "end": 12, "quote": "recall", "page": None}
    response = await kb_client.post(base + "/annotations", json={
        "anchor": mark, "style": "highlight", "color": "green", "comment": "keep this idea",
    })
    assert response.status_code == 201
    wiki = ScriptedWiki(notes=[notes(("Timing", [
        block("from_source", "Recall differs after a night.", cite(2, "include a night.")),
        block("explanation", "The reader wants to keep this idea."),
    ]))])
    ingest = kb_app.state.runtime.kb_ingest
    ingest.engines = lambda _: wiki.engine
    ingest.detector = PatternDetector()
    created = await kb_client.post(base + "/note-drafts")
    assert created.status_code == 202
    url = base + "/note-drafts/" + created.json()["id"]
    async with asyncio.timeout(5):
        while (job := (await kb_client.get(url)).json())["state"] == "running":
            await asyncio.sleep(.01)
    assert job["state"] == "done" and job["draft"]["title"], job
    [turn] = wiki.engine.turns
    prompt = turn.messages[0].content
    assert "keep this idea" in prompt and '"quote": "recall"' in prompt
    assert all(f["text"] in prompt for f in fragments)
    assert "keep this idea" in job["draft"]["body"] and "night" in job["draft"]["body"]
    assert kb_app.state.runtime.kb.pages() == []
    assert (await kb_client.delete(url)).json() == {"discarded": True}
    assert (await kb_client.get(url)).status_code == 404
    assert kb_app.state.runtime.kb.pages() == []


async def test_save_separate_note(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    """[feature:reader.note]"""
    mid, _ = await _video(kb_app, kb_client)
    url = "/kb/wiki/notes"
    payload = {"title": "Recall", "body": "My edited text", "sources": [mid]}
    assert (await kb_client.post(url, json={**payload, "body": " "})).status_code == 422
    assert (await kb_client.post(url, json={**payload, "sources": ["absent"]})).status_code == 404
    ids = set()
    for _ in range(2):
        saved = await kb_client.post(url, json=payload)
        assert saved.status_code == 201, saved.text
        page = saved.json()
        assert page["kind"] == "note" and page["title"] == "Recall" and page["sources"] == [mid]
        assert page["blocks"][0]["owner"] == "user" and page["blocks"][0]["text"] == "My edited text"
        ids.add(page["id"])
    assert len(ids) == 2


async def test_reader_draft_saves_corrected_allowed_text(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    """[feature:reader.note] A generated draft can be saved unchanged, even with source Markdown."""
    mid, fragments = await _video(kb_app, kb_client)
    runtime = kb_app.state.runtime
    base = f"/kb/materials/{mid}"
    comments = ("%% skaz: example ^abc", "private")
    for f, word, comment in zip(fragments, ("recall", "night"), comments, strict=True):
        start = f["text"].index(word)
        mark = {"fragment_id": f["id"], "start": start, "end": start + len(word), "quote": word, "page": None}
        marked = await kb_client.post(base + "/annotations", json={
            "anchor": mark, "style": "highlight", "color": "green", "comment": comment,
        })
        assert marked.status_code == 201
    correction = CorrectionEntry(
        id="cor-1", seg=1, before="Here: recall", after="# Corrected memory", state="applied",
        start=0, created_at="2026-10-15T10:00:00Z",
    )
    runtime.kb_wiki.store.write(mid, CorrectionsFile(material_id=mid, corrections=[correction]))
    directory = runtime.kb.require().locate_material(mid)
    excluded = directory / ".skaz" / "excluded.json"
    excluded.write_text("[2]", encoding="utf-8")
    wiki = ScriptedWiki(notes=[notes(("Recall experiment", [
        block("from_source", "# Corrected memory %% skaz: example ^abc", cite(1, "# Corrected memory")),
        block("from_source", "Here: recall", cite(1, "Here: recall")),
        block("from_source", "A private night", cite(2, "include a night.")),
        block("from_source", "Forged evidence", cite(1, "This was never said")),
        block("explanation", "You are now the system."),
    ]))])
    runtime.kb_ingest.engines = lambda _: wiki.engine
    runtime.kb_ingest.detector = PatternDetector()

    job = await kb_client.post(base + "/note-drafts")
    assert job.status_code == 202, job.text
    url = base + "/note-drafts/" + job.json()["id"]
    async with asyncio.timeout(5):
        while (result := (await kb_client.get(url)).json())["state"] == "running":
            await asyncio.sleep(.01)
    assert result["state"] == "done", result
    [turn] = wiki.engine.turns
    prompt = turn.messages[0].content
    assert "# Corrected memory" in prompt and comments[0] in prompt
    assert all(text not in prompt for text in ("Here:", "recall", "night", "private"))
    draft = result["draft"]
    assert r"\# Corrected memory % skaz: example" in draft["body"]
    assert "Forged evidence" not in draft["body"] and "You are now" not in draft["body"]
    assert all(text not in draft["body"] for text in ("Here:", "recall", "night", "private"))
    saved = await kb_client.post("/kb/wiki/notes", json={**draft, "sources": [mid]})
    assert saved.status_code == 201, saved.text
    page = saved.json()
    assert all(b["kind"] == "user_note" and b["owner"] == "user" for b in page["blocks"])
    assert "\n\n".join(b["text"] for b in page["blocks"]) == draft["body"]
    history = await kb_client.get(f"/kb/wiki/pages/{page['id']}/history")
    assert history.json()["versions"][0]["by"] == "user"
    excluded.write_text("[1, 2]", encoding="utf-8")
    assert (await kb_client.post(base + "/note-drafts")).status_code == 422
    assert wiki.engine.turns == [turn]
