"""Imports which agree on an identity only after the HTTP response arrives."""

from __future__ import annotations

import asyncio
import threading
from pathlib import Path
from typing import Any

import httpx
import pytest

from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.markdown.source import FragmentInput, Origin
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources import service as source_service
from skaz.knowledge.sources.intake import Prepared, prepare_pdf
from skaz.knowledge.sources.service import SourceEvent
from tests.knowledge.pdf_fixtures import line, make_pdf
from tests.knowledge.source_corpus import CLEAN_EN
from tests.knowledge.test_source_service import service_with


def _overlap_extractions(monkeypatch: pytest.MonkeyPatch, count: int) -> None:
    """Let every initial duplicate check see an empty library before any publish."""
    barrier = threading.Barrier(count, timeout=10)

    def together(*args: Any, **kwargs: Any) -> Prepared:
        barrier.wait()
        return prepare_pdf(*args, **kwargs)

    monkeypatch.setattr(source_service, "prepare_pdf", together)


async def test_two_urls_and_local_file_publish_same_bytes_once(
    ready: KnowledgeService, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = make_pdf([line(CLEAN_EN[0], 700)], title="Paper")
    local = tmp_path / "local.pdf"
    local.write_bytes(payload)
    sources = service_with(ready, lambda _req: httpx.Response(
        200, headers={"content-type": "application/pdf"}, content=payload,
    ))
    events: list[SourceEvent] = []
    sources.subscribe(events.append)
    _overlap_extractions(monkeypatch, 3)
    results = await asyncio.gather(
        sources.add_link("https://first.example/paper.pdf", INBOX_ID),
        sources.add_link("https://second.example/copy.pdf", INBOX_ID),
        asyncio.to_thread(sources.add_file, local, INBOX_ID),
    )
    assert len(ready.materials()) == 1
    assert len({result.material_id for result in results}) == 1
    assert sum(result.existing for result in results) == 2
    assert events == [SourceEvent("material_ready", results[0].material_id)]


async def test_different_bytes_for_same_doi_are_serialised(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        payload = make_pdf([line(CLEAN_EN[int(request.url.host == "doi.org")], 700)])
        return httpx.Response(200, headers={"content-type": "application/pdf"}, content=payload)

    sources = service_with(ready, handler)
    _overlap_extractions(monkeypatch, 2)
    first, second = await asyncio.gather(
        sources.add_link("https://doi.org/10.1000/ABC", INBOX_ID),
        sources.add_link("https://publisher.example/doi/full/10.1000/abc", INBOX_ID),
    )
    assert first.material_id == second.material_id and first.existing != second.existing


async def test_saved_web_page_keeps_exact_folder_preference_without_material_scan(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    url = "https://site.example/page"
    exact = ready.create_material(
        INBOX_ID, "Exact", "web", [FragmentInput(text="exact")],
        origin=Origin.model_validate({"type": "url", "url": url + "-short", "final_url": url + "/"}),
    )
    ready.create_material(INBOX_ID, "Competing", "web", [FragmentInput(text="other")],
                          origin=Origin(type="url", url=url))

    def unexpected(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("Looked up every material or fetched an existing page")

    monkeypatch.setattr(ready, "materials", unexpected)
    result = await service_with(ready, unexpected).add_web_page(url + "/#section", INBOX_ID, to_wiki=False)
    assert result.existing and result.material_id == exact.manifest.id
