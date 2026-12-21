"""Seed the date index in the import worker while guarded paragraphs are available."""

from __future__ import annotations

import logging
from collections.abc import Callable
from datetime import UTC, datetime

from ..api.schemas_explore_common import KbPublicationDate
from ..science.store import ScienceStore
from ..service import KnowledgeService
from ..sources.guard.visibility import ExclusionsUnreadable, excluded_segs
from .dates import extract_local_publication, extract_science_ref
from .store import FreshnessStore


def record_import(
    kb: KnowledgeService, material_id: str, excluded: frozenset[int], *, catalogues: bool,
) -> bool:
    """Save local evidence and report whether an opted-in catalogue lookup is pending."""
    record = kb.material_repo.get(material_id)
    if record is None:
        return False
    store = FreshnessStore(kb.db)
    paragraphs = store.first_fragments(material_id, excluded=excluded)
    root = kb.library_root
    publication = extract_local_publication(record, root, paragraphs)
    pending = False
    if catalogues and (publication.precision == "unknown" or publication.guess):
        ref = extract_science_ref(record, root, paragraphs)
        pending = bool(ref.doi or ref.arxiv_id)
    if not pending:
        publication = publication.model_copy(update={"checked_at": datetime.now(UTC)})
    saved = store.save_publication(material_id, publication)
    return saved and pending and ScienceStore(kb.db, kb.settings).enabled()


def _local(kb: KnowledgeService, mid: str, store: FreshnessStore) -> KbPublicationDate | None:
    record = kb.material_repo.get(mid)
    if record is None:
        return None
    try:
        excluded = excluded_segs(kb, mid)
        paragraphs = store.first_fragments(mid, excluded=excluded)
        publication = extract_local_publication(record, kb.library_root, paragraphs)
        if publication.guess or publication.year is None:
            ref = extract_science_ref(record, kb.library_root, paragraphs)
            if ref.doi or ref.arxiv_id:
                return publication  # A later, opted-in lookup must remain possible.
        return publication.model_copy(update={"checked_at": datetime.now(UTC)})
    except (ExclusionsUnreadable, OSError, ValueError):
        logging.getLogger(__name__).info("Publication review deferred for an unavailable material")
        return None


def backfill_local(
    kb: KnowledgeService, *, mid: str | None = None, stop: Callable[[], bool] | None = None,
) -> None:
    """Under the library writer lock. Read only missing dates and old local estimates.

    Each batch commits its progress. If the source is inaccessible, leave its
    checkpoint in place for the next scan. A manual edit always wins.
    """
    store = FreshnessStore(kb.db)
    cursor = ""
    while not (stop and stop()):
        with kb.db.read() as db:
            rows = db.execute(
                """SELECT m.id,p.origin,p.guess FROM materials m
                   LEFT JOIN material_publications p ON p.material_id=m.id
                   LEFT JOIN publication_local_review q ON q.id=m.id
                   WHERE m.id>? AND (? IS NULL OR m.id=?) AND (p.material_id IS NULL OR q.id IS NOT NULL)
                   ORDER BY m.id LIMIT 32""", (cursor, mid, mid),
            ).fetchall()
        if not rows:
            return
        cursor = rows[-1]["id"]
        batch: list[tuple[str, KbPublicationDate | None]] = []
        for row in rows:
            if stop and stop():
                return
            if (row["origin"] in (None, "text", "unknown")
                    or (row["origin"] == "file" and row["guess"])):
                publication = _local(kb, row["id"], store)
                if publication is not None:
                    batch.append((row["id"], publication))
            else:
                batch.append((row["id"], None))
        with kb.db.transaction() as db:
            for material_id, value in batch:
                if value is not None:
                    # A legacy guessed range may now be known to be meaningless.
                    db.execute("""DELETE FROM material_publications WHERE material_id=?
                                  AND (origin='text' OR (origin='file' AND guess))""", (material_id,))
                    store.save_publication(material_id, value, keep_user=True)
                db.execute("DELETE FROM publication_local_review WHERE id=?", (material_id,))
        if mid is not None:
            return
