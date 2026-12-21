"""Select the original again to upgrade a verified, read-only old representation."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path
from typing import Any

import httpx

from skaz.knowledge.library.layout import SERVICE_DIR
from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.markdown.source import FragmentInput, Origin
from skaz.knowledge.sources import figures, regions
from skaz.knowledge.sources.document_card import CARD_NAME
from skaz.knowledge.sources.intake import Original, prepare_pdf

from .test_document_structures import bars


async def test_legacy_upgrade_never_reuses_an_old_anchor(
    kb_app: Any,
    kb_client: httpx.AsyncClient,
    tmp_path: Path,
) -> None:
    await kb_client.post("/kb/library", json={})
    sources = kb_app.state.runtime.kb_sources
    path = tmp_path / "Trips.pdf"
    data = bars([22, 36, 31])
    path.write_bytes(data)
    prepared = prepare_pdf(
        data,
        fallback="Trips",
        origin=Origin(type="file", file_name=path.name),
        original=Original("original.pdf", data=data),
    )
    old = replace(
        prepared,
        origin=Origin.model_validate(prepared.origin.model_dump(exclude={"extraction_version"})),
        fragments=[FragmentInput("Trips", page=1), FragmentInput("Previously cited", page=1)],
    )
    saved = await sources.add_prepared(old, INBOX_ID, to_wiki=False)
    mid = saved.material_id
    files = sources._material_files(mid)
    original = files.directory / SERVICE_DIR / CARD_NAME
    before = original.read_bytes()
    first = sources.add_file(path, INBOX_ID, to_wiki=False)
    assert first.existing and first.material_id == mid
    after = sources._material_files(mid)
    assert after.fragments[:2] == files.fragments
    assert any(f.text == "April 36" and f.seg > 2 for f in after.fragments)
    assert after.manifest.origin.extraction_version == 2
    assert after.manifest.origin.size_bytes == len(data)
    assert original.read_bytes() == before
    shown = figures.list_figures(sources, mid)
    assert len(shown.figures) == 1
    chart = shown.figures[0].data
    assert chart is not None and chart.check.passed
    assert "April" in [r.text for r in regions.text_regions(sources, mid, 1, True).regions]
    assert sources.display_content(mid)[0] == "document"
    again = sources.add_file(path, INBOX_ID, to_wiki=False)
    assert again.material_id == mid and again.existing
    assert sources._material_files(mid).fragments == after.fragments
    assert len(sources.kb.materials()) == 1
