"""Page file plumbing shared by the W2 operations (all run under the wiki write lock).

Every rewrite re-reads the file first (``read_page`` marks blocks edited
outside SKAZ as the user's), builds the new document from what is on disk now
and replaces the file only if it still holds the bytes that were read; a
concurrent edit makes SKAZ read again rather than overwrite it.
"""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path

from ..errors import KnowledgeError, NotFound
from ..ids import utc_now
from ..index import indexer
from ..index.scanner import read_page
from ..library.library import Library
from ..markdown.page import Block, PageDocument, RawText, UserParagraph, parse_page, render_page
from ..service import KnowledgeService
from ..store.database import KnowledgeDatabase

MAX_WRITE_ATTEMPTS = 3


class PageChanging(KnowledgeError):
    status_code = 409


def page_path(kb: KnowledgeService, page_id: str) -> tuple[Library, Path]:
    record = kb.page_repo.get(page_id)
    if record is None:
        raise NotFound("Page not found.")
    library = kb.require()
    path = library.root / record.rel_path
    if not path.is_file():
        raise NotFound("The page file is missing. Rescan the library.")
    return library, path


def rewrite(library: Library, path: Path, build: Callable[[PageDocument], PageDocument | None]) -> bool:
    """Apply ``build`` to the current file; ``False`` when it had nothing to change."""
    for _attempt in range(MAX_WRITE_ATTEMPTS):
        read_page(library, path)  # marks externally edited blocks as the user's first
        data = path.read_bytes()
        document = parse_page(data.decode("utf-8"))
        updated = build(document)
        if updated is None:
            return False
        text = render_page(updated)
        if text.encode("utf-8") == data:
            return False
        if library.rewrite_page(path, data, text):
            return True
    raise PageChanging(f"“{path.stem}” kept changing while SKAZ was writing it. Retry when it is saved.")


def reindex(kb: KnowledgeService, library: Library, path: Path, *, expected: str | None = None) -> None:
    # FileChange must be able to identify the exact bytes it wrote if SQLite rolls back.
    # External edits still get user ownership in the index. The next ordinary scan marks the file.
    scanned = read_page(library, path, mark_edits=expected is None)
    if expected is not None and scanned.source != expected.encode():
        raise PageChanging(f"“{path.stem}” changed during the operation. Please retry.")
    indexer.put_page(kb.db, scanned)


def forget_page(db: KnowledgeDatabase, page_id: str) -> None:
    with db.write() as connection:
        connection.execute("DELETE FROM pages WHERE id = ?", (page_id,))
        connection.execute("DELETE FROM wiki_history WHERE page_id = ?", (page_id,))
        connection.execute("""DELETE FROM material_relinks WHERE page_id=?
                              AND library_id=(SELECT library_id FROM library_state WHERE id=1)""",
                           (page_id,))
        connection.execute("DELETE FROM wiki_checked WHERE page_id = ?", (page_id,))
        # C1-a: what was checked about a page that is gone is never reused (rows of a page whose
        # index row is removed otherwise are pruned before the next connection run).
        connection.execute("DELETE FROM wiki_connection_checks WHERE page_a = ? OR page_b = ?",
                           (page_id, page_id))
        connection.execute("DELETE FROM wiki_connection_pending WHERE page_id = ?", (page_id,))


def forget_material(db: KnowledgeDatabase, material_id: str, *, library_id: str | None = None) -> None:
    with db.write() as connection:
        if library_id is not None:
            for table in ("paper_reading", "paper_position", "publication_overrides",
                          "material_activity", "material_relinks"):
                connection.execute(f"DELETE FROM {table} WHERE library_id=? AND material_id=?",
                                   (library_id, material_id))
            connection.execute(
                "INSERT OR REPLACE INTO citation_removals(library_id, material_id, deleted_at) "
                "VALUES (?, ?, ?)",
                (library_id, material_id, utc_now()),
            )
        connection.execute("DELETE FROM materials WHERE id = ?", (material_id,))
        connection.execute("DELETE FROM corrections WHERE material_id = ?", (material_id,))
        # Model outputs survive index rebuilds, but go with an explicitly deleted material.
        connection.execute("DELETE FROM card_diagrams WHERE material_id = ?", (material_id,))
        connection.execute("DELETE FROM wiki_checkpoints WHERE material_id = ?", (material_id,))
        connection.execute("DELETE FROM recognition_answers WHERE material_id = ?", (material_id,))
        connection.execute("DELETE FROM decision_answers WHERE material_id = ?", (material_id,))
        connection.execute("DELETE FROM wiki_partial_results WHERE material_id = ?", (material_id,))
        connection.execute("UPDATE explore_findings SET material_id = NULL WHERE material_id = ?",
                           (material_id,))


def is_user_part(part: object) -> bool:
    """The user's words: their blocks (``user``/``user_edited``, or an agent block edited outside) and
    any unmarked paragraph."""
    if isinstance(part, Block):
        return part.owner != "agent" or not part.hash_matches()
    return isinstance(part, RawText) and bool(part.text.strip())


def user_parts(document: PageDocument) -> int:
    """How many of the user's notes/edited statements the page holds."""
    return sum(
        1 for entry in document.entries() if isinstance(entry.item, UserParagraph) or is_user_part(entry.item)
    )
