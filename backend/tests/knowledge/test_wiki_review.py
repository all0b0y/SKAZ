"""An omission is evidence only from a completed, non-empty concept pass."""
from __future__ import annotations

import asyncio
from typing import Any

import httpx
import pytest

from skaz.knowledge.areas.labelling import MaterialLabeller, TopicLabels
from skaz.knowledge.areas.prompts import LABEL_SCHEMA_TITLE
from skaz.knowledge.areas.topics import TopicStore
from skaz.knowledge.ingest import prompts
from skaz.knowledge.ingest.selection import MENTION_CHARS
from skaz.knowledge.markdown.page import Block, PageDocument, PageMeta
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.wiki.pages_io import PageChanging

from .ingest_support import (
    ScriptedWiki,
    add_material,
    block,
    cite,
    concept,
    concepts,
    match_answer,
    settle,
    wait_finished,
)
from .test_f3_orphan_concepts import ONLY_ENTROPY
from .test_wiki_edits import page_file
from .test_wiki_refresh import _again
from .wiki_support import LECTURE_CONCEPTS, LECTURE_NOTES, ingest_done, settle_wiki, two_sources, wired


async def test_offered_only_until_named_again_or_kept(ready: KnowledgeService) -> None:
    case = await two_sources(ready, conflict=False)
    service = case.service
    mid = case.lecture
    pid = case.concept_id("Температура")
    assert not service.pages_to_check()
    await _again(case, mid, ONLY_ENTROPY)
    [item] = service.pages_to_check()
    assert (item.id, item.title, item.material, item.statement) == (
        pid, "Температура", "Лекция 8", "Показывает энергию частиц.")
    await _again(case, mid, concepts())
    assert service.pages_to_check() == [item]
    await _again(case, mid, LECTURE_CONCEPTS, refresh=False)
    assert not service.pages_to_check()
    await _again(case, mid, ONLY_ENTROPY)
    service.check_page(pid, "keep", item.revision)
    assert not service.pages_to_check()
    ready.rescan()
    await _again(case, mid, ONLY_ENTROPY)
    assert not service.pages_to_check() and page_file(ready, pid).exists()


@pytest.mark.parametrize("reason", ["note", "edited", "external", "deck", "test", "growth", "multi"])
async def test_protected_page_leaves_the_offer_and_a_stale_delete_is_refused(
    ready: KnowledgeService, reason: str,
) -> None:
    case = await two_sources(ready, conflict=False)
    await _again(case, case.lecture, ONLY_ENTROPY)
    [item] = case.service.pages_to_check()
    path = page_file(ready, item.id)
    if reason == "note":
        case.service.add_note(item.id, "Мои слова.", after_block_id=None, section=None)
    elif reason == "edited":
        entry = next(b for b in ready.page_repo.blocks(item.id) if b.kind == "from_source")
        case.service.update_block(item.id, entry.block_id, "Моя формулировка.")
    elif reason == "external":
        path.write_bytes(path.read_bytes() + b"\nOutside.\n")
    elif reason in ("deck", "test"):
        study = PageMeta("pg-study", "test" if reason == "test" else "deck", "Study")
        ready.create_page(PageDocument(study, [
            Block.create("c-item", "from_source", f"Question [[Wiki/Concepts/{item.title}|source]]")]))
    elif reason == "growth":
        more = concepts(concept(item.title, None, [
            block("from_source", "Факт 1.", cite(2, "энергию частиц")),
            block("from_source", "Факт 2.", cite(3, "температура растёт"))]))
        await _again(case, case.lecture, more)
        await _again(case, case.lecture, ONLY_ENTROPY)
    else:
        other = concepts(concept(item.title, None, [
            block("from_source", "Сведения.", cite(2, "измеряется в джоулях на кельвин"))]))
        await _again(case, case.textbook, other)
        await _again(case, case.lecture, ONLY_ENTROPY)
    before = path.read_bytes()
    assert not case.service.pages_to_check()
    with pytest.raises(PageChanging):
        case.service.check_page(item.id, "delete", item.revision)
    assert path.read_bytes() == before


@pytest.mark.parametrize("length", [MENTION_CHARS, MENTION_CHARS + 1])
async def test_short_means_the_statement_without_the_citation_link(ready: KnowledgeService,
                                                                length: int) -> None:
    first = concepts(concept("Деталь", None, [block("from_source", "а" * length, cite(2, "энергию частиц"))]))
    wiki = ScriptedWiki(concepts=[first, ONLY_ENTROPY])
    ingest, service = wired(ready, wiki)
    ingest.update_settings(write_notes_automatically=False)
    mid = add_material(ready, "Курс", "Лекция")
    for _ in range(2):
        await ingest_done(ingest, mid)
        await settle_wiki(service, ingest)
    assert bool(service.pages_to_check()) == (length <= MENTION_CHARS)


@pytest.mark.parametrize("reason", ["empty", "failed", "stopped", "notes"])
async def test_an_incomplete_run_never_offers_a_page(
    ready: KnowledgeService, reason: str, monkeypatch: pytest.MonkeyPatch,
) -> None:
    case = await two_sources(ready, conflict=False)
    mid = case.lecture
    case.wiki.queues[prompts.CONCEPTS_SCHEMA_TITLE].append(concepts() if reason == "empty" else ONLY_ENTROPY)
    case.wiki.queues[prompts.MATCH_SCHEMA_TITLE].append(match_answer(1))
    case.wiki.queues[prompts.NOTES_SCHEMA_TITLE].append(LECTURE_NOTES)
    if reason == "failed":
        def fail(*args: object, **kwargs: object) -> bool:
            raise OSError("No space")

        monkeypatch.setattr(ready.require(), "rewrite_page", fail)
    if reason == "stopped":
        case.ingest.topics = MaterialLabeller(TopicLabels(TopicStore(ready)), lambda: None)
        gate = case.wiki.gate = asyncio.Event()
        gate.set()

        def hold(_: object) -> str:
            gate.clear()
            return "{}"

        case.wiki.queues.setdefault(LABEL_SCHEMA_TITLE, []).append(hold)
    if reason == "notes":
        case.service.delete_page(case.note_id(mid))
        job = await case.ingest.request_notes(mid)
    else:
        job = await case.ingest.request_ingest(mid)
    if reason == "stopped":
        await settle(lambda: not gate.is_set())
        await case.ingest.cancel(job.id)
        gate.set()
    result = await wait_finished(case.ingest, job.id)
    await settle_wiki(case.service, case.ingest)
    assert result.state == ("failed" if reason == "failed" else "done")
    assert not case.service.pages_to_check()


async def test_keep_and_delete_from_review_over_http(kb_app: Any, kb_client: httpx.AsyncClient) -> None:
    await kb_client.post("/kb/library", json={})
    runtime = kb_app.state.runtime
    case = await two_sources(runtime.kb, conflict=False, runtime=runtime)
    await _again(case, case.lecture, ONLY_ENTROPY)
    root = "/kb/wiki/check"
    [item] = (await kb_client.get(root)).json()["pages"]
    data = {"choice": "delete", "revision": item["revision"]}
    endpoint = root + "/" + item["id"]
    assert (await kb_client.post(endpoint, json={**data, "choice": "later"})).status_code == 422
    undo = (await kb_client.post(endpoint, json=data)).json()["undo_id"]
    assert undo and not (await kb_client.get(root)).json()["pages"]
    assert (await kb_client.post("/kb/wiki/recently-deleted/" + undo + "/restore")).status_code == 200
    assert (await kb_client.post(endpoint, json={**data, "choice": "keep"})).status_code == 200
    assert not (await kb_client.get(root)).json()["pages"]


@pytest.mark.parametrize("reason", ["renamed", "deck", "test"])
async def test_a_manual_title_or_study_using_the_statement_protects_it(
    ready: KnowledgeService, reason: str,
) -> None:
    case = await two_sources(ready, conflict=False)
    await _again(case, case.lecture, ONLY_ENTROPY)
    [item] = case.service.pages_to_check()
    if reason == "renamed":
        case.service.rename_page(item.id, "Термометрия")
    else:
        # A saved Study question based on an agent block cites the original material directly.
        from skaz.knowledge.markdown.page import parse_page
        page = parse_page(page_file(ready, item.id).read_text())
        claim = next(b for b in page.blocks() if b.kind == "from_source")
        meta = PageMeta("pg-study", "test" if reason == "test" else "deck", "Study")
        ready.create_page(PageDocument(meta, [
            Block.create("c-item", "from_source", "Question", cites=claim.cites)]))
    assert not case.service.pages_to_check()


async def test_watch_for_a_last_second_edit_at_review_delete(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from skaz.knowledge.wiki import review

    case = await two_sources(ready, conflict=False)
    await _again(case, case.lecture, ONLY_ENTROPY)
    [item] = case.service.pages_to_check()
    path = page_file(ready, item.id)
    updated = path.read_bytes() + b"\nNew work.\n"
    original = review.offer

    def race(*args: Any) -> list[review.ReviewPage]:
        result = original(*args)
        path.write_bytes(updated)
        return result

    monkeypatch.setattr(review, "offer", race)
    with pytest.raises(PageChanging):
        case.service.check_page(item.id, "delete", item.revision)
    assert path.read_bytes() == updated
