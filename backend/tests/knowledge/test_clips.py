"""Saving a fragment never creates a second source."""

from typing import Any

import httpx

from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.markdown.source import FragmentInput, Origin
from skaz.knowledge.sources.intake import Original, prepare_pdf
from skaz.knowledge.sources.visual import LinkedFramePolicy, RetrievedFrame, encode_png_rgb
from skaz.media_source import VideoSource

from .pdf_fixtures import line, make_pdf


async def test_requested_still_and_edit(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    """[feature:media.moments] Only an explicitly retained, permitted still can be returned."""
    await kb_client.post("/kb/library", json={})
    sources = kb_app.state.runtime.kb_sources
    video = sources.kb.create_material(
        INBOX_ID,
        "Lecture",
        "video_link",
        [FragmentInput(text="Sleep consolidates memory.", start_ms=0, end_ms=3300)],
        origin=Origin(type="url", url="https://youtu.be/abcdefghijk"),
    )
    base = f"/kb/materials/{video.manifest.id}"
    make = {
        "title": "Sleep",
        "target": {"kind": "moment", "start_ms": 1000, "end_ms": 3000},
        "keep_still": True,
    }
    calls = []

    async def retrieve(source: VideoSource, times: tuple[int, ...]) -> list[RetrievedFrame]:
        calls.append((source.video_id, times))
        return [RetrievedFrame(encode_png_rgb(3, 2, bytes(18)), times[0])]

    sources.visual.frame_retriever = retrieve
    assert (await kb_client.post(base + "/clips", json=make)).json()["still_frame_id"] is None
    assert not calls
    sources.visual.frame_policy = LinkedFramePolicy(True, True)
    assert (await kb_client.get(base + "/playback")).json()["stills"] == "allowed"
    saved = (await kb_client.post(base + "/clips", json=make)).json()
    assert calls == [("abcdefghijk", (1000,))]
    assert saved["text"] == "Sleep consolidates memory."
    frame_id = saved["still_frame_id"]
    assert frame_id and (await kb_client.get(f"{base}/saved-frames/{frame_id}")).status_code == 200
    clip = base + "/clips/" + saved["id"]
    edited = (await kb_client.patch(clip, json={"note": "Review", "title": "Memory"})).json()
    assert edited == {**saved, "title": "Memory", "note": "Review"}
    assert (await kb_client.patch(clip, json={"note": None})).json()["note"] is None
    assert (await kb_client.patch(clip, json={"title": " "})).status_code == 422
    assert (await kb_client.patch(clip, json={"target": make["target"]})).status_code == 422
    await kb_client.delete(clip)
    assert (await kb_client.delete(clip)).status_code == 404


async def test_clip_area_and_slide(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    """[feature:media.area] Record the selected words only and link back to the slide."""
    await kb_client.post("/kb/library", json={})
    sources = kb_app.state.runtime.kb_sources
    pdf = make_pdf(
        [
            line("Recall after sleep is better than recall after rest.", 720)
            + line("Recall after repeated practice.", 90)
            + b"q 100 0 0 100 400 250 cm /Im1 Do Q\n"
        ],
        image=True,
    )
    prepared = prepare_pdf(
        pdf,
        origin=Origin(type="file", file_name="slides.pptx"),
        fallback="Slides",
        original=Original("original.pdf", data=pdf),
    )
    item = await sources.add_prepared(prepared, INBOX_ID, to_wiki=False)
    base = f"/kb/materials/{item.material_id}/clips"
    rect = {"x": 0, "y": 0, "w": 1, "h": 0.5}
    area = {"kind": "area", "slide": 1, "page": None, "rect": rect}
    version = (await kb_client.get(base.removesuffix("/clips"))).json()["version"]
    orientation = {"rotate": 90, "flipX": True, "flipY": False}
    request = {"target": area, "title": "Morning", "orientation": orientation}
    assert (await kb_client.post(base, json={**request, "version": "0"*64})).status_code == 422
    saved = await kb_client.post(base, json={**request, "version": version})
    assert saved.status_code == 201, saved.text
    assert saved.json()["text"] == "Recall after sleep is better than recall after rest."
    assert saved.json()["target"] == area
    assert saved.json()["version"] == version
    assert saved.json()["orientation"] == orientation
    sources.kb.rescan()
    assert (await kb_client.get(base)).json()["clips"] == [saved.json()]
    slide = {"kind": "slide", "slide": 1}
    whole = (await kb_client.post(base, json={"target": slide, "title": "Slide"})).json()
    assert "practice" in whole["text"] and "sleep" in whole["text"]
    figure = {"kind": "figure", "figure_id": "fig-1-1"}
    kept = await kb_client.post(base, json={"target": figure, "title": "Image"})
    assert kept.status_code == 201 and kept.json()["target"] == figure
    for target in ({**area, "page": 1}, {**area, "slide": 5}, {**slide, "slide": 2}):
        assert (await kb_client.post(base, json={"target": target, "title": "x"})).status_code == 422
    assert len((await kb_client.get(base)).json()["clips"]) == 3
