"""Seed the date index in the import worker while guarded paragraphs are available."""

from __future__ import annotations

from datetime import UTC, datetime

from ..science.store import ScienceStore
from ..service import KnowledgeService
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
