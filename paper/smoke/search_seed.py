"""A search in rounds, written where the service keeps it. Only for a disposable window test.

Usage: search_seed.py <profile> <found|arxiv|working|piled|watched>. No agent and no catalogue is asked.
`arxiv`: OpenAlex refused every request. `piled`: eighteen papers wait for a decision, with the advice of the specialist. `watched`: a check of the
watched topic has just brought papers.
"""

import json
import sys
import tempfile
from pathlib import Path

# The service has to be loaded before its parts.
import skaz.knowledge.api  # noqa: F401
from skaz.knowledge.api.schemas_explore_common import KbRunBudget, KbRunCounters
from skaz.knowledge.api.schemas_science import KbScienceWork
from skaz.knowledge.explore.jobs import SqliteJobStore
from skaz.knowledge.explore.portions import Portions
from skaz.knowledge.explore.rounds import mark
from skaz.knowledge.explore.store import ExploreStore
from skaz.knowledge.explore.watch_store import Outcome, WatchStore
from skaz.knowledge.ids import utc_now_ms
from skaz.knowledge.store.database import KNOWLEDGE_DB_NAME, KnowledgeDatabase

NAMES = [
    "Evening lamps and sleep onset",
    "Warm screens before bed",
    "Blue filters in glasses",
    "Melatonin after daylight",
    "Lamps in the evening delay sleep onset, circadian timing and next-morning alertness in adults who read",
    "Light at work",
    "Sleep of shift workers",
    "Reading by candlelight",
]


def work(n: int, title: str) -> dict:
    publication = {
        "year": 2020 + n % 6,
        "date": None,
        "precision": "year",
        "origin": "openalex",
        "evidence_url": None,
    }
    access = {
        "paid": False,
        "alternatives_checked": True,
        "free_alternative_ids": [],
        "suggestion_shown_at": None,
        "recommendation": None,
        "publisher_url": None,
    }
    paper = {
        "id": f"W880088000{n}",
        "provider": "openalex",
        "provider_id": f"W880088000{n}",
        "doi": f"10.0000/light.{n}",
        "arxiv_id": None,
        "title": title,
        "authors": ["Paper Fixture"],
        "venue": "Local",
        "publication_type": "article",
        "abstract": f"Field notes: {title.lower()}.",
        "topic_ids": [],
        "publication": publication,
        "referenced_ids": [],
        "cited_by_count": 0,
        "locations": [],
        "access": access,
    }
    return KbScienceWork.model_validate(paper).model_dump(mode="json")


def main(what: str, db: KnowledgeDatabase) -> None:
    names = [*NAMES, *(f"Note {n} on light at night" for n in range(11))] if what == "piled" else NAMES
    jobs, store = SqliteJobStore(db), ExploreStore(db)
    with db.read() as connection:
        topic = connection.execute("SELECT id FROM explore_topics WHERE title = 'Blue light'").fetchone()[
            "id"
        ]
    used = 0 if what == "working" else 15
    budget = KbRunBudget(
        unit="candidate", limit=15, used=used, remaining=15 - used, total_used=used, batch=1, free_only=False
    )
    query = "light in the evening"
    job = jobs.create("explore", query, "plan", budget)
    rounds = [
        {"kind": "words", "terms": ["evening light", "sleep onset"], "seeds": [], "cited": []},
        {"kind": "words", "terms": ["blue light glasses"], "seeds": [], "cited": []},
        {"kind": "citations", "terms": [], "seeds": ["W8800880000"], "cited": []},
    ]
    request = {"query": query, "origin": {"kind": "search"}, "in_rounds": True, "rounds": rounds}
    if what == "watched":
        request |= {"watch": True, "brought": 4}
        with db.write() as connection:
            now = utc_now_ms()
            connection.execute(
                "UPDATE explore_topics SET watch = 'week', watch_from = ?, watched_at = ? WHERE id = ?",
                (now, now, topic),
            )
    store.create_run(job.id, area_id=None, task_id=None, request=request, topic_id=topic)
    ids = [f"W880088000{n}" for n in range(len(names))]
    for index, found, parts in (
        (0, ids[:5], ("openalex", "arxiv")),
        (1, ids[4:7], ("openalex", "arxiv")),
        (2, ids[7:], ("citing",)),
    ):
        for part in parts:
            refused = part != "arxiv" if what == "arxiv" else (index, part) == (1, "arxiv")
            silent = {"silent": True} if refused else {}
            jobs.complete(
                job.id, mark(index, part), "collect", json.dumps({"ids": [] if silent else found, **silent})
            )
    for n, title in enumerate(names):
        jobs.complete(job.id, ids[n], "collect", json.dumps({"work": work(n, title), "channel": "search"}))
        jobs.complete(job.id, ids[n], "rules", json.dumps({"kept": True, "reason": None}))
        if what == "working" and n > 3:
            continue
        verdict = {"on_topic": True, "fit": 5 if n < 4 else 4, "area_id": None}
        jobs.complete(job.id, ids[n], "decision", json.dumps(verdict))
    counters = KbRunCounters(
        checked=8, after_rules=8, decided=8, on_topic=8, novelty_checked=8, new=8, covered=0
    )
    if what == "working":
        jobs.progress(job.id, stage="decision", budget=budget, counters=counters)
        return
    for n, title in enumerate(names):
        jobs.complete(job.id, ids[n], "novelty", json.dumps({"label": "new", "theses": []}))
        details = {"work": work(n, title), "relevance": 1 - 0.05 * n, "waits": True}
        if n == 4:
            details |= {"same_as": ids[1], "idea_checked": True}
        if what == "piled":
            why = "It measures sleep after lamps." if n % 3 else "Another waiting paper already says this."
            details |= {"portion": n // 4 + 1, "waits": False, "advice": {"keep": n % 3 > 0, "why": why}}
        store.add_finding(
            run_id=job.id,
            task_id=None,
            area_id=None,
            work_id=ids[n],
            channel="search",
            label="new",
            reason="Exactly on your question. New compared with your wiki.",
            theses=[{"text": f"Seen in the field: {title.lower()}.", "label": "new", "wiki_refs": []}]
            if what == "piled"
            else [],
            details=details,
        )
    jobs.progress(job.id, stage="ready", budget=budget, counters=counters)
    if what != "piled":
        Portions(store).bring(store.run(job.id))
    jobs.stop(job.id, "completed")
    if what == "watched":
        WatchStore(db).report(Outcome())


if __name__ == "__main__":
    profile, what = sys.argv[1:]
    base = Path(profile).resolve()
    if base.parent != Path(tempfile.gettempdir()).resolve() or not base.name.startswith("skaz-paper-"):
        raise ValueError("Only isolated Paper smoke profiles can be seeded.")
    database = KnowledgeDatabase(base / "data" / KNOWLEDGE_DB_NAME)
    try:
        main(what, database)
    finally:
        database.close()
