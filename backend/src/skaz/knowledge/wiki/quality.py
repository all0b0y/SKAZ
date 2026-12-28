"""How well the wiki holds up, counted from what SKAZ records anyway (Settings → Wiki → Wiki quality).

The checks of ingest leave counters in its jobs, the page history knows whose edit a version is. Nothing is
measured again here and no text leaves the database: these are numbers to notice a change by, for example
after another wiki model was chosen.
"""
from __future__ import annotations

from dataclasses import dataclass

from ..service import KnowledgeService

#: Concept pages the user deleted: the page and its history are gone, so the number is kept apart.
DELETED_KEY = "wiki.quality.deleted_concepts"
_COUNTERS = ("statements_checked", "statements_unsupported", "concepts_joined", "concepts_not_explained")


@dataclass(frozen=True)
class WikiQuality:
    #: Statements compared with their source for meaning, and those left out as not supported.
    statements_checked: int
    statements_unsupported: int
    #: Found concepts that got no page: details of a broader one, and names the material doesn't explain.
    concepts_joined: int
    concepts_not_explained: int
    concepts: int
    #: Concept pages that rest on a single statement of a source.
    concepts_one_statement: int
    #: Concept pages whose text the user corrected, and those the user deleted.
    concepts_edited: int
    concepts_deleted: int


def count_deleted(kb: KnowledgeService) -> None:
    kb.settings.set(DELETED_KEY, int(kb.settings.get(DELETED_KEY, 0)) + 1)


def wiki_quality(kb: KnowledgeService) -> WikiQuality:
    with kb.db.read() as connection:
        sums = ", ".join(f"COALESCE(SUM(json_extract(counters, '$.{name}')), 0)" for name in _COUNTERS)
        # A material that was retried or refreshed is counted once, by its last finished full build.
        checked = connection.execute(
            f"SELECT {sums} FROM ingest_jobs WHERE job_id IN (SELECT id FROM ("
            "SELECT j.id, max(j.created_at || printf('%012d', j.rowid)) FROM jobs j "
            "JOIN ingest_jobs i ON i.job_id = j.id "
            "WHERE j.kind IN ('ingest', 'refresh') AND j.state = 'done' AND i.scope = 'full' "
            "GROUP BY coalesce(j.target_id, j.id)))").fetchone()
        concepts = connection.execute("SELECT COUNT(*) FROM pages WHERE kind = 'concept'").fetchone()[0]
        single = connection.execute(
            "SELECT COUNT(*) FROM (SELECT p.id FROM pages p JOIN blocks b ON b.page_id = p.id "
            "WHERE p.kind = 'concept' AND b.kind = 'from_source' AND b.retired = 0 "
            "GROUP BY p.id HAVING COUNT(*) = 1)").fetchone()[0]
        edited = connection.execute(
            "SELECT COUNT(DISTINCT h.page_id) FROM wiki_history h JOIN pages p ON p.id = h.page_id "
            "WHERE p.kind = 'concept' AND h.author = 'user' AND h.summary = 'Edited the page'").fetchone()[0]
    statements, unsupported, joined, not_explained = (int(value) for value in checked)
    return WikiQuality(
        statements_checked=statements, statements_unsupported=unsupported, concepts_joined=joined,
        concepts_not_explained=not_explained, concepts=int(concepts), concepts_one_statement=int(single),
        concepts_edited=int(edited), concepts_deleted=int(kb.settings.get(DELETED_KEY, 0)))
