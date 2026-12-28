"""Moving evidence to a page is a user decision, including at the next ingest."""
from __future__ import annotations

from dataclasses import replace
from pathlib import Path
from typing import Any

import httpx
import pytest

from skaz.knowledge.ingest.prompts import CONCEPTS_SCHEMA_TITLE, MATCH_SCHEMA_TITLE
from skaz.knowledge.markdown.page import Block, PageDocument, PageMeta, parse_page, render_page
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.wiki.history import history
from skaz.knowledge.wiki.pages_io import PageChanging

from .ingest_support import ScriptedWiki, add_material, block, cite, concept, concepts
from .test_b20_page_actions import all_files
from .test_wiki_edits import page_file
from .wiki_support import ENTROPY_TITLE, ingest_done, settle_wiki, two_sources, wired


def _read(kb: KnowledgeService, pid: str) -> PageDocument:
    return parse_page(page_file(kb, pid).read_bytes().decode())


def _files(kb: KnowledgeService) -> dict[str, bytes]:
    return {p.id: page_file(kb, p.id).read_bytes() for p in kb.pages()}


async def test_move_preserves_words_retargets_study_and_undo_restores_both(ready: KnowledgeService) -> None:
    case = await two_sources(ready, conflict=False)
    src, dst = case.concept_id(ENTROPY_TITLE), case.concept_id("Температура")
    statement = next(b for b in _read(ready, src).blocks() if b.kind == "from_source")
    case.service.update_block(src, statement.id, "Я  уточнил: ё и е\u0308.")
    case.service.add_note(src, "Мои  две строки.\nВторая.", after_block_id=None, section=None)
    case.service.add_note(dst, "На второй странице.", after_block_id=None, section=None)
    path = page_file(ready, src)
    raw = "\r\nРучной  текст.\t\r\n".encode()
    path.write_bytes(path.read_bytes() + raw)
    ready.rescan()
    for study in ("deck", "test"):
        meta = PageMeta("pg-" + study, "deck" if study == "deck" else "test", study)
        body = f"Question [[Wiki/Concepts/{ENTROPY_TITLE}#^{statement.id}|as written]]"
        ready.create_page(PageDocument(meta, [Block.create("c-question", "from_source", body)]))
    words = [b.render().encode() for pid in (src, dst) for b in _read(ready, pid).blocks()
             if b.owner != "agent"]
    before = _files(ready)
    versions = history(ready, src)
    calls = len(case.wiki.engine.turns)
    key = case.service.merge_page(src, dst)
    assert not case.service.deleted_pages() and not path.exists()
    content = page_file(ready, dst).read_bytes()
    assert raw in content and all(w in content for w in words)
    merged = _read(ready, dst)
    assert set(merged.meta.sources) == {case.lecture, case.textbook}
    assert {ENTROPY_TITLE, "Энтропия", "entropy"} <= set(merged.meta.aliases)
    assert len([b for b in merged.blocks() if b.kind == "from_source"]) == 5
    assert merged.block(statement.id) == parse_page(
        before[src].decode()).block(statement.id)
    for pid in ("pg-deck", "pg-test", case.note_id(case.lecture), case.note_id(case.textbook)):
        assert dst in [edge.target for edge in case.service.graph.edges() if edge.source == pid]
        assert f"Wiki/Concepts/{ENTROPY_TITLE}" not in page_file(ready, pid).read_text()
    assert f"#^{statement.id}|as written" in page_file(ready, "pg-test").read_text()
    case.service.undo_merge(key)
    assert before == _files(ready)
    assert history(ready, src) == versions
    assert len(case.wiki.engine.turns) == calls


async def test_merge_then_reprocess_either_source_without_a_match_call(ready: KnowledgeService) -> None:
    first = concepts(concept("Энергия", "energy", [
        block("from_source", "Про частицы.", cite(2, "энергию частиц"))], aliases=["Величина"]))
    second = concepts(concept("Беспорядок", None, [
        block("from_source", "Мера.", cite(1, "мера беспорядка"))]))
    alias = first.replace("Энергия", "Величина").replace('"energy"', 'null')
    wiki = ScriptedWiki(concepts=[first, second, first, second, alias])
    ingest, service = wired(ready, wiki)
    ingest.update_settings(write_notes_automatically=False)
    m1, m2 = [add_material(ready, "Курс", name) for name in ("Лекция", "Статья")]

    async def process(mid: str) -> None:
        await ingest_done(ingest, mid)
        await settle_wiki(service, ingest)

    await process(m1)
    await process(m2)
    src = next(p.id for p in ready.pages() if p.sources == (m1,))
    dst = next(p.id for p in ready.pages() if p.sources == (m2,))
    service.merge_page(src, dst)
    assert "Величина" in _read(ready, dst).meta.aliases
    ready.rescan()
    for mid in (m1, m2, m1):
        await process(mid)
        assert [p.id for p in ready.pages(kind="concept")] == [dst]
        claims = [b for b in _read(ready, dst).blocks() if b.kind == "from_source"]
        assert len(claims) == 2 and {c.material_id for b in claims for c in b.cites} == {m1, m2}
    assert not wiki.turns(MATCH_SCHEMA_TITLE)
    assert len(wiki.turns(CONCEPTS_SCHEMA_TITLE)) == 5


async def test_only_identical_claims_from_the_same_passage_fold(ready: KnowledgeService) -> None:
    case = await two_sources(ready, conflict=False)
    src, dst = case.concept_id("Температура"), case.concept_id(ENTROPY_TITLE)
    original = next(b for b in _read(ready, src).blocks() if b.kind == "from_source")
    target = _read(ready, dst)
    other = next(b for b in target.blocks() if b.kind == "from_source")
    duplicate = Block.create("c-another", original.kind, original.body, cites=original.cites)
    other_place = Block.create("c-more", original.kind, original.body, cites=other.cites)
    new = replace(target, parts=[*target.parts, duplicate, other_place])
    page_file(ready, dst).write_text(render_page(new))
    ready.rescan()
    case.service.merge_page(src, dst)
    copies = [b for b in _read(ready, dst).blocks() if b.body == original.body]
    assert len(copies) == 2 and {b.cites for b in copies} == {original.cites, other.cites}


@pytest.mark.parametrize("changed", ["source", "target", "link"])
async def test_undo_will_not_overwrite_a_newer_file(ready: KnowledgeService, changed: str) -> None:
    case = await two_sources(ready, conflict=False)
    src, dst = case.concept_id("Температура"), case.concept_id(ENTROPY_TITLE)
    path = page_file(ready, src)
    key = case.service.merge_page(src, dst)
    if changed == "source":
        path.write_text("An unrelated file.")
    else:
        pid = dst if changed == "target" else case.note_id(case.lecture)
        case.service.add_note(pid, "Новое.", after_block_id=None, section=None)
    before = all_files(case)
    with pytest.raises(PageChanging, match=r"changed|name"):
        case.service.undo_merge(key)
    assert before == all_files(case)


@pytest.mark.parametrize("undo", [False, True])
async def test_merge_and_undo_roll_back_across_files(ready: KnowledgeService, undo: bool,
                                                     monkeypatch: pytest.MonkeyPatch) -> None:
    case = await two_sources(ready, conflict=False)
    src, dst = case.concept_id(ENTROPY_TITLE), case.concept_id("Температура")
    key = case.service.merge_page(src, dst) if undo else ""
    before, ids = all_files(case), _files(ready)
    real = ready.require().rewrite_page
    calls = 0

    def fail(path: Path, expected: bytes, text: str) -> bool:
        nonlocal calls
        calls += 1
        return False if calls == 2 else real(path, expected, text)

    monkeypatch.setattr(ready.require(), "rewrite_page", fail)
    with pytest.raises(PageChanging):
        if undo:
            case.service.undo_merge(key)
        else:
            case.service.merge_page(src, dst)
    assert calls == 2
    assert all_files(case) == before and _files(ready) == ids
    assert not case.service.deleted_pages()
    monkeypatch.setattr(ready.require(), "rewrite_page", real)
    case.service.undo_merge(key or case.service.merge_page(src, dst))
    assert ready.page_repo.get(src) and ready.page_repo.get(dst)


async def test_merge_routes_reject_self_and_notes_and_can_undo(kb_app: Any,
                                                              kb_client: httpx.AsyncClient) -> None:
    await kb_client.post("/kb/library", json={})
    runtime = kb_app.state.runtime
    case = await two_sources(runtime.kb, conflict=False, runtime=runtime)
    src, dst = case.concept_id(ENTROPY_TITLE), case.concept_id("Температура")
    endpoint = f"/kb/wiki/pages/{src}/merge"
    for invalid in (src, case.note_id(case.lecture)):
        assert (await kb_client.post(endpoint, json={"into_id": invalid})).status_code == 409
    reply = await kb_client.post(endpoint, json={"into_id": dst})
    key = reply.json()["undo_id"]
    assert (await kb_client.post(f"/kb/wiki/recently-deleted/{key}/restore")).status_code == 404
    assert (await kb_client.post(f"/kb/wiki/merges/{key}/undo")).status_code == 200
    assert (await kb_client.post(f"/kb/wiki/merges/{key}/undo")).status_code == 404


async def test_roll_back_unsynced_external_edits_without_changing_a_marker(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from skaz.knowledge.index import indexer

    case = await two_sources(ready, conflict=False)
    src, dst = case.concept_id(ENTROPY_TITLE), case.concept_id("Температура")
    path = page_file(ready, dst)
    claim = next(b for b in _read(ready, dst).blocks() if b.kind == "from_source")
    path.write_bytes(path.read_bytes().replace(claim.body.encode(), b"Edited  outside\tSKAZ."))
    before = all_files(case)

    def failed_index(*args: object) -> None:
        raise OSError("Index failed")

    monkeypatch.setattr(indexer, "put_page", failed_index)
    with pytest.raises(OSError, match="Index failed"):
        case.service.merge_page(src, dst)
    assert all_files(case) == before
    assert not case.service.deleted_pages()


async def test_custom_headings_travel_with_unmarked_notes(ready: KnowledgeService) -> None:
    case = await two_sources(ready, conflict=False)
    src, dst = case.concept_id(ENTROPY_TITLE), case.concept_id("Температура")
    path = page_file(ready, src)
    raw = "### Моя  мысль\r\n\r\nСлова  с отступом.\t\r\n".encode()
    path.write_bytes(path.read_bytes() + b"\r\n" + raw)
    original = path.read_bytes()
    key = case.service.merge_page(src, dst)
    assert raw in page_file(ready, dst).read_bytes()
    case.service.undo_merge(key)
    assert path.read_bytes() == original


async def test_links_typed_with_a_merged_name_work_in_the_reader_and_graph(ready: KnowledgeService) -> None:
    from skaz.knowledge.wiki.links import LinkResolver

    case = await two_sources(ready, conflict=False)
    src, dst = case.concept_id(ENTROPY_TITLE), case.concept_id("Температура")
    key = case.service.merge_page(src, dst)
    for i, name in enumerate((ENTROPY_TITLE, "entropy")):
        page_id = f"pg-new-{i}"
        question = Block.create("c-question", "from_source", f"See [[{name}]]")
        ready.create_page(PageDocument(PageMeta(page_id, "deck", "Deck " + str(i)), [question]))
        assert dst in {e.target for e in case.service.graph.read_incident(page_id)}
        assert LinkResolver(ready.db, targets={name}).resolve(name).page_id == dst
        assert dst in {e.target for e in case.service.graph.edges() if e.source == page_id}
    case.service.undo_merge(key)
    assert not any(e.target == dst and e.source.startswith("pg-new-") for e in case.service.graph.edges())
    assert LinkResolver(ready.db).resolve(ENTROPY_TITLE).page_id == src


async def test_same_opening_words_in_different_statements_do_not_fold(ready: KnowledgeService) -> None:
    case = await two_sources(ready, conflict=False)
    src, dst = case.concept_id(ENTROPY_TITLE), case.concept_id("Температура")
    original = next(b for b in _read(ready, dst).blocks() if b.kind == "from_source")
    for pid, suffix in ((src, "первое"), (dst, "второе")):
        page = _read(ready, pid)
        text = f"Это [[Понятие]] означает {suffix}."
        addition = Block.create("c-other-" + pid, "from_source", text, cites=original.cites)
        page_file(ready, pid).write_text(render_page(replace(page, parts=[*page.parts, addition])))
    ready.rescan()
    case.service.merge_page(src, dst)
    text = page_file(ready, dst).read_text()
    assert "означает первое." in text and "означает второе." in text
