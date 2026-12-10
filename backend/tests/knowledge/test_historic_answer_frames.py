"""Saved archive frame previews verify existing, locally stored evidence."""
from __future__ import annotations

from base64 import b64decode
from typing import Any

import httpx

from skaz.knowledge.chats.model import Chat, FrameCitation, Message, TextPart
from skaz.knowledge.ids import utc_now
from skaz.knowledge.library.layout import SERVICE_DIR
from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.markdown.source import Origin
from skaz.knowledge.permissions.search_rules import ChatRules
from skaz.knowledge.sources.duplicates import content_hash
from skaz.knowledge.sources.visual import FRAMES_DIR, LinkedFramePolicy, PreparedVisual, VisualSourceLocator
from skaz.visual_transport041.video_frames import frame_citation

from .test_source_visual import make_png


async def test_archive_frame_reads_exact_saved_bytes_without_retrieval(kb_app: Any,
                                                                     kb_client: httpx.AsyncClient) -> None:
    runtime = kb_app.state.runtime
    kb = runtime.kb
    assert kb.connect(None).state == "ready"
    sources = runtime.kb_sources
    url = "https://vimeo.com/42424242"
    material = kb.create_material(INBOX_ID, "Approved lecture", "video_link", [], status="ready",
                                  origin=Origin(type="url", url=url))
    material_id = material.manifest.id
    repo = runtime.kb_chats.repo
    now = utc_now()
    for chat_id in ("old-chat", "sibling-chat"):
        repo.create(Chat(id=chat_id, title=chat_id, title_auto=False, pinned=False, engine="codex",
                         model=None, effort=None, recording_material_id=None, folder_ids=(), unread=False,
                         last_preview="", created_at=now, updated_at=now))
    timestamp = 4120
    link = frame_citation(url, timestamp)
    citation = FrameCitation(material_id, timestamp, link)
    repo.add_messages([
        Message("answer-saved", "old-chat", 0, "assistant", "done", now, (TextPart(link, (citation,)),)),
        Message("answer-plain", "old-chat", 0, "assistant", "done", now, (TextPart(link),)),
    ], {})
    png = make_png(4, 3)
    sha = content_hash(png)
    sources.visual.frame_policy = LinkedFramePolicy(retrieval_permitted=True, retention_permitted=True)
    loc = VisualSourceLocator(kind="video_frame", material_id=material_id, source_url=url,
                              timestamp_ms=timestamp)
    frame = PreparedVisual(loc, png, "image/png", 4, 3, sha, retention_permitted=True)
    saved, = sources.retain_video_frames(material_id, [frame], cited_sha256s=[sha],
                                         citation_refs=["answer-saved"])
    sources.visual.frame_policy = LinkedFramePolicy()

    def unexpected_retrieval(*_args: object) -> None:
        raise AssertionError("A historical preview must never retrieve a frame.")

    sources.visual.frame_retriever = unexpected_retrieval
    listed = (await kb_client.get("/kb/chats/old-chat/answer-frames")).json()
    assert listed == [{
        "message_id": "answer-saved", "frame_id": saved.frame_id, "material_id": material_id,
        "label": "Approved lecture", "timestamp_ms": timestamp, "pinned": False, "retained": True,
    }]
    route = f"/kb/chats/old-chat/messages/answer-saved/frames/{saved.frame_id}"
    payload = await kb_client.get(route)
    assert payload.status_code == 200
    response = payload.json()
    assert response["frame_id"] == saved.frame_id and response["media_type"] == "image/png"
    assert response["size"] == len(png) and b64decode(response["data"]) == png
    for wrong in (route.replace("old-chat", "sibling-chat"), route.replace("answer-saved", "answer-plain"),
                  route.replace(saved.frame_id, "wrong-frame")):
        assert (await kb_client.get(wrong)).status_code == 404
    runtime.kb_search_rules.set_chat("old-chat", ChatRules(excluded=(material_id,)))
    assert (await kb_client.get("/kb/chats/old-chat/answer-frames")).json() == []
    assert (await kb_client.get(route)).status_code == 404
    runtime.kb_search_rules.set_chat("old-chat", ChatRules())
    location = kb.material_repo.get(material_id).rel_dir
    stored = kb.library_root / location / SERVICE_DIR / FRAMES_DIR / saved.file_name
    stored.write_bytes(make_png(4, 3, (200, 100, 50)))
    assert (await kb_client.get(route)).status_code == 404
    stored.unlink()
    assert (await kb_client.get(route)).status_code == 404
