"""EX3 (Explore v2): searches, finding states, filters, «From Explore», Discuss; fixtures only."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from skaz.knowledge.api.contract_routes import ContractFailure
from skaz.knowledge.api.schemas_explore import KbFinding, KbFunnelStart, KbSearchPlanItem, KbSearchRename
from skaz.knowledge.api.schemas_explore_common import KbPublicationUpdate
from skaz.knowledge.api.schemas_science import KbScienceText, KbScienceWork
from skaz.knowledge.errors import NotFound
from skaz.knowledge.freshness.store import FreshnessStore
from skaz.knowledge.library.library import EXPLORE_FOLDER_ID
from tests.knowledge.test_b2_funnel import REAL_ABSTRACT, UNKNOWN, add_material, run_to_end, work
from tests.knowledge.test_b2_funnel import parts as parts


async def search(p: SimpleNamespace, query: str = "agents", **filters: object) -> list[KbFinding]:
    run = await run_to_end(p, KbFunnelStart(query=query, channels=["search"]))
    return await page(p, run.id, **filters)


async def page(p: SimpleNamespace, run_id: str, **filters: object) -> list[KbFinding]:
    found = await p.funnel.findings(run_id=run_id, **filters)
    return [f for g in found.groups for f in g.findings]


async def test_opening_and_not_for_me_change_the_state_and_the_count(parts: SimpleNamespace) -> None:
    parts.science.search_works = [work(1, topics=["T1"]), work(2, topics=["T1"])]
    run = await run_to_end(parts, KbFunnelStart(query="agents", channels=["search"]))
    first = await page(parts, run.id)
    assert {f.state for f in first} == {"new"}
    assert (await parts.funnel.searches()).items[0].unseen == 2
    one, other = sorted(first, key=lambda f: f.work.id)
    assert (await parts.funnel.mark_seen(one.id)).state == "seen"
    (listed,) = (await parts.funnel.searches()).items
    assert (listed.id, listed.owner, listed.unseen) == (run.id, "explore", 1)

    assert (await parts.funnel.dismiss(other.id)).state == "dismissed"
    assert [f.work.id for f in await page(parts, run.id)] == ["work-1"]
    assert [f.work.id for f in await page(parts, run.id, show="dismissed")] == ["work-2"]
    assert [f.work.id for f in await page(parts, run.id, show="seen")] == ["work-1"]
    assert (await parts.funnel.searches()).items[0].unseen == 0
    assert (await parts.funnel.restore(other.id)).state == "seen"

    # A later search never offers the same works again (found before), opened or dismissed.
    again = await run_to_end(parts, KbFunnelStart(query="agents again", channels=["search"]))
    assert await page(parts, again.id) == []


LONG_TITLE = "Routing between experts changes how agents plan"


def paper(n: int, **facts: object) -> KbScienceWork:
    """A work with only the given identity; ``n`` gives it a catalogue id of its own."""
    return work(n, topics=["T1"]).model_copy(update={"title": f"Title {n}", "authors": [], **facts})


#: One paper as two catalogues list it: another id, and only one fact in common.
SAME_PAPER = {
    "doi": ({"doi": "10.1234/Routing"}, {"doi": "https://doi.org/10.1234/routing"}),
    "arxiv": ({"arxiv_id": "2401.01234", "doi": "10.1234/journal"}, {"arxiv_id": "2401.01234v3"}),
    "arxiv_doi": ({"arxiv_id": "2401.01234"}, {"doi": "10.48550/arXiv.2401.01234"}),
    "title_and_author": (
        {"title": LONG_TITLE, "authors": ["Ann Lee", "Bo Chen"], "doi": "10.1234/preprint"},
        {"title": LONG_TITLE.upper() + ".", "authors": ["Ann Lee"], "doi": "10.9999/journal"},
    ),
}


@pytest.mark.parametrize("facts", SAME_PAPER.values(), ids=SAME_PAPER)
async def test_a_removed_paper_does_not_return_under_another_id(
    parts: SimpleNamespace, facts: tuple[dict[str, object], dict[str, object]]
) -> None:
    parts.science.search_works = [paper(1, **facts[0])]
    first = await run_to_end(parts, KbFunnelStart(query="agents", channels=["search"]))
    (removed,) = await page(parts, first.id)
    await parts.funnel.dismiss(removed.id)
    # What was removed is remembered without the search that found it.
    await parts.funnel.delete_search(first.id)

    parts.science.search_works = [paper(2, **facts[1]), paper(3)]
    assert [f.work.id for f in await search(parts, "agents again")] == ["work-3"]


async def test_a_restored_paper_may_be_offered_again_under_another_id(parts: SimpleNamespace) -> None:
    parts.science.search_works = [paper(1, doi="10.1234/routing")]
    first = await run_to_end(parts, KbFunnelStart(query="agents", channels=["search"]))
    (found,) = await page(parts, first.id)
    await parts.funnel.dismiss(found.id)
    await parts.funnel.restore(found.id)
    # Still found before, so the same scope does not repeat it while that search is kept.
    parts.science.search_works = [paper(2, doi="10.1234/routing")]
    assert await search(parts, "agents again") == []
    await parts.funnel.delete_search(first.id)
    assert [f.work.id for f in await search(parts, "agents once more")] == ["work-2"]


async def test_not_for_me_covers_every_listing_of_the_paper(parts: SimpleNamespace) -> None:
    # The second listing is tied to the third only through the first one.
    parts.science.search_works = [
        paper(1, doi="10.1234/routing", arxiv_id="2401.01234"),
        paper(2, doi="10.1234/routing"),
        paper(3, arxiv_id="2401.01234"),
        paper(4),
    ]
    # Searches of earlier versions kept every record. One in rounds joins them, see test_explore_rounds.
    plan = [KbSearchPlanItem(area_id=None, label="agents", terms=["agents"])]
    run = await run_to_end(parts, KbFunnelStart(query="agents", plan=plan, channels=["search"]))
    by_work = {f.work.id: f for f in await page(parts, run.id)}
    assert len(by_work) == 4
    await parts.funnel.dismiss(by_work["work-2"].id)
    assert [f.work.id for f in await page(parts, run.id)] == ["work-4"]
    assert (await parts.funnel.searches()).items[0].unseen == 1
    await parts.funnel.restore(by_work["work-3"].id)
    assert {f.work.id for f in await page(parts, run.id)} == set(by_work)


async def test_a_different_paper_with_a_similar_card_is_still_offered(parts: SimpleNamespace) -> None:
    parts.science.search_works = [
        paper(1, title=LONG_TITLE, authors=["Ann Lee"]),
        paper(2, title="Editorial", authors=["Ann Lee"]),
    ]
    for found in await search(parts):
        await parts.funnel.dismiss(found.id)
    parts.science.search_works = [
        paper(3, title=LONG_TITLE, authors=["Someone Else"]),
        paper(4, title="Editorial", authors=["Ann Lee"]),
    ]
    assert {f.work.id for f in await search(parts, "agents again")} == {"work-3", "work-4"}


async def test_open_copy_is_checked_and_a_paper_without_text_is_dropped(parts: SimpleNamespace) -> None:
    parts.science.search_works = [
        work(1, topics=["T1"]),
        work(2, paid=True, abstract=None, topics=["T1"]),
        work(3, paid=True, abstract=REAL_ABSTRACT, topics=["T1"]),
    ]
    run = await run_to_end(parts, KbFunnelStart(query="agents", channels=["search"]))
    findings = {f.work.id: f for f in await page(parts, run.id)}
    assert set(findings) == {"work-1", "work-3"}  # work-2: neither an open text nor a real abstract
    assert (findings["work-1"].access, findings["work-1"].read_url) == (
        "open",
        "https://example.org/read/work-1",
    )
    assert findings["work-3"].access == "paid"
    assert [f.work.id for f in await page(parts, run.id, free_only=True)] == ["work-1"]
    (listed,) = (await parts.funnel.searches()).items
    assert listed.no_text == 1


async def test_year_type_filters_and_sorts(parts: SimpleNamespace) -> None:
    parts.science.search_works = [
        work(1, year=2025, cited=40, topics=["T1"]),
        work(2, year=2026, cited=3, topics=["T1"]),
    ]
    run = await run_to_end(parts, KbFunnelStart(query="agents", channels=["search"]))
    assert [f.work.id for f in await page(parts, run.id, year_from=2026)] == ["work-2"]
    assert [f.work.id for f in await page(parts, run.id, sort="cited")] == ["work-1", "work-2"]
    assert [f.work.id for f in await page(parts, run.id, sort="newest")] == ["work-2", "work-1"]
    assert await page(parts, run.id, types=["preprint"]) == []
    assert len(await page(parts, run.id, types=["peer_reviewed"])) == 2


async def test_year_filter_keeps_undated_after_known_before_pagination(parts: SimpleNamespace) -> None:
    parts.science.search_works = [
        work(1, cited=98, topics=["T1"]).model_copy(update={"publication": UNKNOWN}),
        work(2, year=2025, cited=2, topics=["T1"]),
        work(3, year=2026, cited=80, topics=["T1"]),
    ]
    run = await run_to_end(parts, KbFunnelStart(query="agents", channels=["search"]))
    calls = list(parts.science.calls)
    assert [f.work.id for f in await page(parts, run.id, sort="cited")] == ["work-1", "work-3", "work-2"]
    first = await parts.funnel.findings(run_id=run.id, sort="cited", year_from=2025, year_to=2025, limit=1)
    (dated,) = first.groups[0].findings
    assert dated.work.id == "work-2" and first.next_cursor == "1"
    second = await parts.funnel.findings(
        run_id=run.id, sort="cited", year_from=2025, year_to=2025, limit=1, cursor=first.next_cursor
    )
    (undated,) = second.groups[0].findings
    assert undated.work.id == "work-1" and second.next_cursor is None
    assert dated.work.publication.checked_at and undated.work.publication.checked_at
    assert parts.science.calls == calls


async def test_finding_dates_survive_enrichment_and_follow_the_material(parts: SimpleNamespace) -> None:
    parts.science.search_works = [work(1, topics=["T1"], abstract=REAL_ABSTRACT)]
    (finding,) = await search(parts)
    original = parts.funnel.store.finding(finding.id).details["work"]
    update = KbPublicationUpdate(year=2024, month=2, day=29)
    saved = await parts.funnel.set_finding_publication(finding.id, update)
    assert saved.origin == "user" and str(saved.date) == "2024-02-29" and saved.checked_at
    # A pending paid-access check can complete with the old snapshot after the user edited the date.
    parts.funnel.store.update_details(finding.id, {"work": original})
    (edited,) = await page(parts, finding.run_id)
    assert edited.work.publication == saved and edited.work.title == finding.work.title
    assert not await page(parts, finding.run_id, year_from=2025)
    with pytest.raises(NotFound):
        await parts.funnel.set_finding_publication("missing", update)
    hidden = await parts.funnel.set_finding_publication(finding.id, KbPublicationUpdate(none=True))
    assert (hidden.origin, hidden.year, hidden.precision) == ("user", None, "unknown")
    (undated,) = await page(parts, finding.run_id, year_from=2025)
    assert undated.work.publication == hidden
    parts.science.texts[finding.work.id] = KbScienceText(
        work_id=finding.work.id, kind="abstract_only", text=REAL_ABSTRACT,
        source_url=None, access=finding.work.access,
    )
    added = await parts.funnel.add_to_materials(finding.id)
    publications = FreshnessStore(parts.kb.db)
    assert publications.get_publication(added.material_id) == hidden
    publications.save_publication(added.material_id, saved)
    assert (await parts.funnel.finding(finding.id)).work.publication == saved
    with pytest.raises(ContractFailure) as stale:
        await parts.funnel.set_finding_publication(finding.id, KbPublicationUpdate(none=True))
    assert stale.value.status == 409 and publications.get_publication(added.material_id) == saved


async def test_date_correction_follows_a_work_but_never_replaces_a_manual_material_date(
    parts: SimpleNamespace,
) -> None:
    parts.science.search_works = [work(1, doi="10.1000/example", topics=["T1"])]
    (first,) = await search(parts)
    source = parts.funnel.store.finding(first.id)
    corrected = await parts.funnel.set_finding_publication(first.id, KbPublicationUpdate(year=2022))
    parts.science.search_works = [work(2, topics=["T1"])]
    (other,) = await search(parts, "related")
    repeat = parts.funnel.store.add_finding(
        run_id=other.run_id, task_id=None, area_id=None, work_id=first.work.id, channel="search",
        label="new", reason=source.reason, theses=source.theses, details=source.details,
    )
    assert (await parts.funnel.finding(repeat)).work.publication == corrected
    # A separate import got there first and the user explicitly marked that copy as undated.
    material_id = add_material(parts.kb, "Other copy", "https://doi.org/10.1000/example")
    no_date = KbPublicationUpdate(none=True).publication()
    store = FreshnessStore(parts.kb.db)
    store.save_publication(material_id, no_date)
    parts.science.texts[first.work.id] = KbScienceText(
        work_id=first.work.id, kind="abstract_only", text=REAL_ABSTRACT,
        source_url=None, access=first.work.access,
    )
    added = await parts.funnel.add_to_materials(first.id)
    assert added.material_id == material_id and store.get_publication(material_id) == no_date
    assert (await parts.funnel.finding(repeat)).work.publication == no_date
    assert (await parts.funnel.finding(other.id)).work.publication == other.work.publication


async def test_add_to_materials_lands_in_from_explore_without_the_wiki(parts: SimpleNamespace) -> None:
    parts.science.search_works = [work(1, topics=["T1"])]
    (finding,) = await search(parts)
    parts.science.texts["work-1"] = KbScienceText(
        work_id="work-1",
        kind="arxiv_html",
        text="Section 1. The paper.",
        source_url="https://arxiv.org/html/1",
        access=finding.work.access,
    )
    added = await parts.funnel.add_to_materials(finding.id)
    assert (added.content, added.to_wiki) == ("full_text", False)
    assert FreshnessStore(parts.kb.db).get_publication(added.material_id) == finding.work.publication
    ((_, folder_id, to_wiki),) = parts.sources.prepared
    assert (folder_id, to_wiki) == (EXPLORE_FOLDER_ID, False)
    assert any(f.id == EXPLORE_FOLDER_ID and f.name == "From Explore" for f in parts.kb.folders())
    assert (await parts.funnel.finding(finding.id)).state == "materials"
    again = await parts.funnel.add_to_materials(finding.id)  # a second click adds nothing
    assert again.material_id == added.material_id and len(parts.sources.prepared) == 1


async def test_discuss_opens_one_chat_on_the_card_and_downloads_nothing(parts: SimpleNamespace) -> None:
    parts.science.search_works = [work(1, title="Routing experts", abstract=REAL_ABSTRACT, topics=["T1"])]
    (finding,) = await search(parts)
    reads_before = parts.science.count("read_text")
    talk = await parts.funnel.discuss(finding.id)
    assert parts.chats.created == ["Routing experts"]
    # FX-3 (replaces UX-7a): the card is service context on each turn, never a fake user message.
    assert parts.chats.sent == []
    assert talk.material_id is None
    assert parts.science.count("read_text") == reads_before
    assert (await parts.funnel.discuss(finding.id)).chat_id == talk.chat_id
    assert len(parts.chats.created) == 1


async def test_rename_and_delete_a_search(parts: SimpleNamespace) -> None:
    parts.science.search_works = [work(1, topics=["T1"])]
    run = await run_to_end(parts, KbFunnelStart(query="agents", channels=["search"]))
    renamed = await parts.funnel.rename_search(run.id, KbSearchRename(name="MoE routing"))
    assert renamed.name == "MoE routing"
    await parts.funnel.delete_search(run.id)
    assert (await parts.funnel.searches()).items == []
    with pytest.raises(NotFound):
        await parts.funnel.rename_search(run.id, KbSearchRename(name="x"))
