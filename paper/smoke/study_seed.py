"""Local-only fixtures for Study, Explore and Notifications. Run before opening the isolated window."""

import sys
import tempfile
from pathlib import Path

from skaz.knowledge.api.schemas_explore_common import KbRunBudget
from skaz.knowledge.api.schemas_science import KbScienceWork
from skaz.knowledge.chats.model import Chat
from skaz.knowledge.chats.store import ChatRepository
from skaz.knowledge.corrections.model import CorrectionEntry, CorrectionsFile
from skaz.knowledge.corrections.store import CorrectionStore
from skaz.knowledge.explore.jobs import SqliteJobStore
from skaz.knowledge.explore.store import ExploreStore
from skaz.knowledge.ids import new_id, utc_now
from skaz.knowledge.ingest.pages import spaced
from skaz.knowledge.markdown.page import Block, Cite, PageDocument, PageMeta
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.study.format import DraftCard, DraftQuestion, deck_parts, test_parts
from skaz.knowledge.study.service import StudyService


def findings(kb: KnowledgeService, page_id: str) -> None:
    jobs, store = SqliteJobStore(kb.db), ExploreStore(kb.db)
    budget = KbRunBudget(
        unit="candidate", limit=30, used=1, remaining=29, total_used=1, batch=1, free_only=True
    )
    chat_id = new_id("chat")
    ChatRepository(kb.db).create(
        Chat(
            chat_id,
            "Early observations",
            False,
            False,
            "codex",
            None,
            None,
            None,
            (),
            False,
            "",
            utc_now(),
            utc_now(),
        )
    )
    origins = [
        {"kind": "search"},
        {"kind": "chat", "chat_id": chat_id},
        {"kind": "wiki_gap", "page_id": page_id, "gap": "one_source"},
        {"kind": "chat", "chat_id": chat_id},
        {"kind": "chat", "chat_id": chat_id},
    ]
    for i, origin in enumerate(origins):
        query = ["Blue light", "Spring flowers", "Leaf shape", "Meadow grass", "Dry seeds"][i]
        job = jobs.create("explore", query, "ready", budget)
        store.create_run(job.id, area_id=None, task_id=None, request={"origin": origin, "query": query})
        jobs.stop(job.id, "completed")
        work_id = f"W990099000{i}"
        work = {
            "id": work_id,
            "provider": "openalex",
            "provider_id": work_id,
            "doi": f"10.0000/fixture.{i}",
            "arxiv_id": None,
            "title": f"Observing {query}",
            "authors": ["Paper Fixture"],
            "venue": "Local",
            "publication_type": "article",
            "abstract": f"Field notes about {query}.",
            "topic_ids": [],
            "publication": {
                "year": (1859, 2008, 2018, 1994, 2021)[i],
                "date": None,
                "precision": "year",
                "origin": "openalex",
                "evidence_url": None,
            },
            "referenced_ids": [],
            "cited_by_count": 0,
            "locations": [],
            "access": {
                "paid": False,
                "alternatives_checked": True,
                "free_alternative_ids": [],
                "suggestion_shown_at": None,
                "recommendation": None,
                "publisher_url": None,
            },
        }
        store.add_finding(
            run_id=job.id,
            task_id=None,
            area_id=None,
            work_id=work_id,
            channel="search",
            label="new",
            reason="An observation to compare",
            theses=[],
            details={
                "work": KbScienceWork.model_validate(work).model_dump(mode="json"),
                "relevance": 0.9 - 0.1 * i,
                "wiki_refs": [{"page_id": page_id, "title": "Field notes"}],
            },
        )


def seed(kb: KnowledgeService) -> None:
    folder = kb.create_folder("Observations")
    sentence = "The iris has three petals and three sepals. The petals are blue."
    source = kb.create_material(folder.id, "Botany notebook", "text", [FragmentInput(sentence)])
    mid = source.manifest.id
    cites = (Cite(mid, 1, sentence),)
    page_id = new_id("pg")

    def page(kind, title, parts, key=None):
        meta = PageMeta(
            key or new_id("pg"), kind, title=title, language="en", sources=(mid,), folders=(folder.id,)
        )
        kb.create_page(PageDocument(meta, spaced(parts)))
        return meta.skaz_id

    explanation = new_id("c")
    page("concept", "Field notes", [Block.create(explanation, "from_source", sentence, cites=cites)], page_id)
    cards = [
        ("What is the flower?", "The flower is an iris."),
        ("Count the petals", "There are three petals."),
        ("What is the colour?", "The petals are blue."),
        ("Count the sepals", "There are three sepals."),
        ("How many parts in all?", "Six parts in all."),
        ("What is blue?", "The petals are blue."),
    ]
    page(
        "deck",
        "Garden cards",
        deck_parts([(new_id("c"), DraftCard(q, a, cites)) for q, a in cards], "en", new_id),
    )
    archived = page(
        "deck",
        "Archive cards",
        deck_parts([(new_id("c"), DraftCard("Which flower?", "Iris", cites))], "en", new_id),
    )
    questions = [
        DraftQuestion("choice", "Choose a colour", ("Blue",), cites, wrong=("Red", "White")),
        DraftQuestion("multi", "Which parts?", ("Petals", "Sepals"), cites, wrong=("Cones",)),
        DraftQuestion("short", "Name the flower", ("iris",), cites),
        DraftQuestion("open", "Describe the flower", (sentence,), cites),
    ]
    page("test", "Garden quiz", test_parts([(new_id("c"), q) for q in questions], "en", new_id))
    StudyService(kb, None, language=lambda: "en").shelf.archive(archived)
    kb.notify(
        "material_ready",
        "Notebook ready",
        body="A local source is ready.",
        subject={"type": "material", "id": mid},
    )
    kb.notify(
        "discrepancy",
        "Compare two notes",
        body="Two counts disagree.",
        requires_action=True,
        subject={"type": "page", "id": page_id, "block_id": explanation},
        payload={
            "page_id": page_id,
            "explanation_block_id": explanation,
            "sides": [
                {"material_title": "Note A", "text": "Three petals."},
                {"material_title": "Note B", "text": "Four petals."},
            ],
        },
    )
    kb.notify(
        "link_failed",
        "Source moved",
        body="Check the link.",
        requires_action=True,
        payload={"url": "https://example.invalid/old", "material_id": mid},
    )
    spelling = kb.create_material(folder.id, "Check spelling", "text", [FragmentInput("purpl iriss")])
    sid = spelling.manifest.id
    edits = [
        CorrectionEntry(
            id=new_id("cor"),
            seg=1,
            before=before,
            after=after,
            start=start,
            state="doubtful",
            created_at=utc_now(),
        )
        for before, after, start in [("purpl", "purple", 0), ("iriss", "iris", 6)]
    ]
    CorrectionStore(kb).write(sid, CorrectionsFile(material_id=sid, corrections=edits))
    kb.notify(
        "doubtful_corrections",
        "Check two words",
        body="Uncertain words",
        requires_action=True,
        subject={"type": "material", "id": sid},
        payload={"material_id": sid, "correction_ids": [e.id for e in edits]},
    )
    findings(kb, page_id)


if __name__ == "__main__":
    data, root = (Path(arg).resolve() for arg in sys.argv[1:])
    base = data.parent
    if (
        base.parent != Path(tempfile.gettempdir()).resolve()
        or not base.name.startswith("skaz-paper-")
        or data != base / "data"
        or root != base / "Documents" / "SKAZ"
        or any(item.is_symlink() for item in root.rglob("*"))
    ):
        raise ValueError("Only isolated Paper smoke profiles can be seeded.")
    service = KnowledgeService(data, documents_dir=root.parent, documents_sandbox=root.parent)
    try:
        service.start()
        if service.require().root.resolve() != root or service.materials():
            raise ValueError("Expected an empty, connected smoke library.")
        seed(service)
    finally:
        service.close()
