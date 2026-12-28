"""Folder overview coverage with real indexed concept pages and scripted answers."""
from __future__ import annotations

from skaz.knowledge.ingest.prompts import CONCEPTS_SCHEMA_TITLE
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.wiki.overview import MAX_CHARS
from skaz.knowledge.wiki.service import WikiService

from .ingest_support import ScriptedWiki, add_material, block, cite, concept, concepts
from .test_wr6_notes import make_ingest
from .wiki_support import OVERVIEW, ingest_done


async def test_all_lectures_reach_the_overview_and_omissions_are_logged(ready: KnowledgeService) -> None:
    wiki = ScriptedWiki()
    ingest = make_ingest(ready, wiki)
    for i in range(12):
        quotes = [f"Лекция {i}, положение {n}." for n in range(15)]
        mid = add_material(ready, "Курс", f"Лекция {i}", [FragmentInput(text=q) for q in quotes], "text")
        items = [block("from_source", quote.ljust(221, "а"), cite(n, quote))
                 for n, quote in enumerate(quotes, 1)]
        if i == 11:
            answer = concepts(*(concept(f"Подтема {n:02}", None, [item]) for n, item in enumerate(items)))
        else:
            answer = concepts(concept(f"Тема {i}", None, items))
        wiki.queues[CONCEPTS_SCHEMA_TITLE].append(answer)
        await ingest_done(ingest, mid)
    service = WikiService(ready, ingest)
    service.connect()
    folder = next(f.id for f in ready.folders() if f.name == "Курс")
    job = await service.write_overview(folder)
    await service.jobs.wait(job.id)
    prompt = wiki.turns(OVERVIEW)[-1].messages[0].content
    counts = [prompt.count(f"Лекция {i}, положение ") for i in range(12)]
    assert min(counts) > 0 and max(counts) - min(counts) <= 1
    assert sum(counts) * 221 <= MAX_CHARS
    assert any(f"Лекция 11, положение {i}." in prompt for i in range(10, 15))
    assert any("left out" in line.message for line in ingest.job(job.id).journal)
    await service.close()
    await ingest.close()


async def test_pages_take_turns_within_a_material(ready: KnowledgeService) -> None:
    wiki = ScriptedWiki()
    ingest = make_ingest(ready, wiki)
    names = ("Аксон", "Мембрана", "Ядро")
    quotes = [f"Положение номер {n}." for n in range(30)]
    mid = add_material(ready, "Курс", "Лекция", [FragmentInput(text=q) for q in quotes], "text")
    wiki.queues[CONCEPTS_SCHEMA_TITLE].append(concepts(*(concept(name, None, [
        block("from_source", f"{name}, тезис {n}.", cite(n + 1, quotes[n]))
        for n in range(start, start + 10)]) for name, start in zip(names, (0, 10, 20), strict=True))))
    await ingest_done(ingest, mid)
    service = WikiService(ready, ingest)
    service.connect()
    job = await service.write_overview(next(f.id for f in ready.folders() if f.name == "Курс"))
    await service.jobs.wait(job.id)
    prompt = wiki.turns(OVERVIEW)[-1].messages[0].content
    assert [prompt.count(f"{name}, тезис") for name in names] == [5, 5, 5]
    assert any("left out" in line.message for line in ingest.job(job.id).journal)
    await service.close()
    await ingest.close()


async def test_more_pages_than_places_samples_the_whole_range(ready: KnowledgeService) -> None:
    wiki = ScriptedWiki()
    ingest = make_ingest(ready, wiki)
    quotes = [f"Положение номер {n:02}." for n in range(30)]
    mid = add_material(ready, "Курс", "Лекция", [FragmentInput(text=q) for q in quotes], "text")
    wiki.queues[CONCEPTS_SCHEMA_TITLE].append(concepts(*(concept(f"Тема {n:02}", None, [
        block("from_source", quote, cite(n + 1, quote))]) for n, quote in enumerate(quotes))))
    await ingest_done(ingest, mid)
    service = WikiService(ready, ingest)
    service.connect()
    job = await service.write_overview(next(f.id for f in ready.folders() if f.name == "Курс"))
    await service.jobs.wait(job.id)
    prompt = wiki.turns(OVERVIEW)[-1].messages[0].content
    assert all(any(q in prompt for q in quotes[i:i + 2]) for i in range(0, 30, 2))
    await service.close()
    await ingest.close()
