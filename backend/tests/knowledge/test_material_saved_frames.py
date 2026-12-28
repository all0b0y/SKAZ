"""The material can reopen old pin-only frames locally, with no answer guessed for them."""
from __future__ import annotations

from base64 import b64decode
from pathlib import Path
from typing import Any

import httpx
import pytest

from skaz.knowledge.library.fsio import dump_json, read_json
from skaz.knowledge.library.layout import MATERIAL_MANIFEST, SERVICE_DIR
from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.markdown.source import Origin
from skaz.knowledge.sources.duplicates import content_hash
from skaz.knowledge.sources.visual import (
    FRAMES_DIR,
    FRAMES_INDEX_FILE,
    LinkedFramePolicy,
    PreparedVisual,
    VisualSourceLocator,
)

from .test_source_visual import make_png

_SOURCE = "https://vimeo.com/42424242"
_OTHER_SOURCE = "https://vimeo.com/53535353"


def _saved_pin(kb_app: Any) -> tuple[str, str, Path, Path, bytes]:
    runtime = kb_app.state.runtime
    kb = runtime.kb
    assert kb.connect(None).state == "ready"
    material = kb.create_material(
        INBOX_ID, "Pinned clip", "video_link", [], origin=Origin(type="url", url=_SOURCE),
    )
    material_id = material.manifest.id
    source = runtime.kb_sources
    png = make_png(4, 3)
    locator = VisualSourceLocator(
        kind="video_frame", material_id=material_id, source_url=_SOURCE, timestamp_ms=4120,
    )
    prepared = PreparedVisual(locator, png, "image/png", 4, 3, content_hash(png), retention_permitted=True)
    source.visual.frame_policy = LinkedFramePolicy(retrieval_permitted=True, retention_permitted=True)
    frame = source.pin_video_frame(material_id, prepared)
    assert frame.retained_because == ("pinned",) and not frame.citation_refs
    source.visual.frame_policy = LinkedFramePolicy()

    def unexpected_retrieval(*_args: object) -> None:
        raise AssertionError("The local saved-frame routes must never retrieve any image.")

    source.visual.frame_retriever = unexpected_retrieval
    path = material.directory / SERVICE_DIR / FRAMES_DIR / frame.file_name
    return material_id, frame.frame_id, material.directory, path, png


async def test_a_legacy_pin_is_visible_only_in_its_own_material(
    kb_app: Any, kb_client: httpx.AsyncClient,
) -> None:
    material_id, frame_id, _, _, png = _saved_pin(kb_app)
    kb = kb_app.state.runtime.kb
    sibling = kb.create_material(
        INBOX_ID, "Another copy", "video_link", [], origin=Origin(type="url", url=_SOURCE),
    )
    route = f"/kb/materials/{material_id}/saved-frames"
    listing = await kb_client.get(route)
    assert listing.status_code == 200, listing.text
    assert listing.json() == [{"frame_id": frame_id, "timestamp_ms": 4120, "pinned": True}]
    image = await kb_client.get(f"{route}/{frame_id}")
    assert image.status_code == 200, image.text
    payload = image.json()
    assert payload["frame_id"] == frame_id and payload["media_type"] == "image/png"
    assert payload["size"] == len(png) and b64decode(payload["data"]) == png
    sibling_route = f"/kb/materials/{sibling.manifest.id}/saved-frames"
    assert (await kb_client.get(sibling_route)).json() == []
    assert (await kb_client.get(f"{sibling_route}/{frame_id}")).status_code == 404
    assert (await kb_client.get(f"{route}/4120")).status_code == 404
    assert (await kb_client.post(f"{route}/{frame_id}")).status_code == 405


@pytest.mark.parametrize("change", ["source", "index-link", "image-link", "missing", "different-bytes"])
async def test_local_preview_checks_source_and_saved_file(kb_app: Any, kb_client: httpx.AsyncClient,
                                                         tmp_path: Path, change: str) -> None:
    material_id, frame_id, directory, path, png = _saved_pin(kb_app)
    if change == "source":
        marker = directory / MATERIAL_MANIFEST
        raw = read_json(marker)
        raw["origin"]["url"] = _OTHER_SOURCE
        marker.write_bytes(dump_json(raw))
    elif change == "index-link":
        index = directory / SERVICE_DIR / FRAMES_INDEX_FILE
        offsite = tmp_path / "retained-copy.json"
        offsite.write_bytes(index.read_bytes())
        index.unlink()
        index.symlink_to(offsite)
    elif change == "image-link":
        sibling_file = tmp_path / "preview-copy.png"
        sibling_file.write_bytes(png)
        path.unlink()
        path.symlink_to(sibling_file)
    elif change == "missing":
        path.unlink()
    else:
        path.write_bytes(make_png(4, 3, (99, 20, 12)))
    route = f"/kb/materials/{material_id}/saved-frames"
    if change != "different-bytes":
        assert (await kb_client.get(route)).json() == []
    assert (await kb_client.get(f"{route}/{frame_id}")).status_code == 404
