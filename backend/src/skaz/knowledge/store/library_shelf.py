"""One library is open at a time; what SKAZ keeps about the others waits in a database of its own.

The library files are the primary copy of materials and pages. Beside them SKAZ keeps what is not in the
files: topics of Explore, page history, removed connections, jobs, notices, study progress. Those rows name
materials and pages of one library, and most of the code reads them without asking which one. So on a switch
the rows themselves leave the main database (``MOVED``) for ``libraries/<hash of the id>.sqlite3`` and come
back when the library is opened again. That file has the same schema, so an older one is brought up to date
by the same steps.

The order makes a cut safe: the leaving rows are first written out and committed, then one transaction of
the main database replaces them and names the new library. Until it commits, the old library is open as it
was; the copy of an open library is never read.
"""
from __future__ import annotations

import hashlib
import sqlite3
from pathlib import Path

from ..errors import LibraryBusy
from ..index import indexer
from . import known_libraries
from .database import KnowledgeDatabase
from .repositories import LibraryStateRepository

#: Rows of one library, parents before children.
MOVED = (
    "notifications",
    # Processing, and the paid answers it can go on from.
    "jobs", "ingest_jobs", "wiki_execution", "wiki_partial_results", "wiki_checkpoints",
    "wiki_checkpoint_answers", "recognition_answers", "decision_answers", "card_diagrams", "speech_carriers",
    # The wiki's own memory.
    "wiki_history", "wiki_checked", "wiki_discrepancies", "wiki_connection_checks", "wiki_connection_pending",
    # Dates and checks of materials.
    "material_publications", "publication_local_review", "material_repeat_checks", "freshness_marks",
    # Explore.
    "explore_topics", "explore_notes", "explore_nights", "explore_calls", "explore_reports", "explore_jobs",
    "explore_checkpoints", "explore_completed_work", "explore_runs", "explore_findings", "explore_readings",
    "explore_work_states", "explore_areas", "explore_area_topics", "explore_area_pages",
    "explore_area_materials", "explore_read_marks", "explore_signals", "research_tasks",
    "research_permissions", "freshness_link_checks", "freshness_link_observations", "repeat_check_runs",
    "weekly_checks",
    # Study.
    "study_blocks", "study_attempts", "study_cards", "study_reviews", "study_items", "study_shelf",
)

#: Rows that name their library themselves and stay.
KEYED = (
    "library_state", "known_libraries", "bb_background_jobs", "bb_chat_adoptions", "bb_chat_bindings",
    "citation_removals", "material_activity", "material_changes", "material_relinks", "paper_position",
    "paper_reading", "publication_overrides", "wiki_deleted", "wiki_kept", "wiki_merged_names",
    "wiki_omitted", "wiki_suppressed",
)

#: Rebuilt from the files of the open library.
REBUILT = indexer.INDEX_TABLES

#: The app's own: settings, conversations (a conversation is bound to its library), the user's memory, usage.
SHARED = (
    "schema_versions", "settings", "search_revision", "chat_context_revision", "decision_events",
    "agent_usage", "external_tools", "science_works", "science_paid_checks", "science_egress",
    "chats", "messages", "chat_threads", "chat_messages", "chat_archive", "chat_branches",
    "chat_context_parts", "chat_exchanges", "chat_history_unread", "chat_result_files",
    "chat_search_rules", "chat_summaries",
    "agent_questions", "agent_sessions", "agent_session_items", "agent_session_deletions",
    "permission_requests", "permission_grants", "research_grants", "mcp_action_grants",
    "paper_dismissed_fixes",
    "web_search_requests", "web_search_grants", "web_citations",
    "bb_background_chunks", "bb_chat_activations", "bb_chat_continuations", "bb_chat_deletions",
    "bb_chat_read_counts", "bb_chat_tool_grants", "bb_chat_turn_inputs", "bb_plan_receipts",
    "bb_record_owners", "bb_source_snapshots",
    "memory_read", "memory_episodes", "memory_facts", "memory_sources", "memory_nights", "memory_changes",
)

BUSY = "SKAZ is still working in this library. Wait until it is done, then open the other one."


class LibraryShelf:
    def __init__(self, db: KnowledgeDatabase, directory: Path) -> None:
        self.db = db
        self.directory = directory

    def path(self, library_id: str) -> Path:
        """The id is read from a file in the user's folder, so it never names a file itself."""
        return self.directory / f"{hashlib.sha256(library_id.encode()).hexdigest()[:32]}.sqlite3"

    def switch(self, leaving: str, arriving: str, root: str) -> None:
        """Everything or nothing. The database is held throughout: no job starts between the two steps."""
        with self.db.write() as connection:
            if _working(connection):
                raise LibraryBusy(BUSY)
            for library_id in (leaving, arriving):  # a new file, or an older one brought up to date
                KnowledgeDatabase(self.path(library_id)).close()
            with self.db.beside(self.path(leaving)), self.db.transaction():
                _replace(connection, source="main", target="shelf")
            with self.db.beside(self.path(arriving)), self.db.transaction():
                indexer.clear_index(self.db)
                _replace(connection, source="shelf", target="main")
                _settle_links(connection)
                LibraryStateRepository(self.db).set(root, arriving)
                known_libraries.opened(connection, arriving, root)


def _working(connection: sqlite3.Connection) -> bool:
    return bool(connection.execute(
        "SELECT EXISTS(SELECT 1 FROM jobs WHERE state = 'running')"
        " OR EXISTS(SELECT 1 FROM explore_jobs WHERE state IN ('running', 'queued'))").fetchone()[0])


def _replace(connection: sqlite3.Connection, *, source: str, target: str) -> None:
    for table in reversed(MOVED):
        connection.execute(f"DELETE FROM {target}.{table}")
    for table in MOVED:
        # By name: a column added by an upgrade stands last, in a new file it stands in its place.
        columns = ", ".join(row[1] for row in connection.execute(f"PRAGMA {source}.table_info({table})"))
        no_rowid = connection.execute(
            "SELECT wr FROM pragma_table_list WHERE schema = 'main' AND name = ?", (table,)).fetchone()[0]
        order = "" if no_rowid else " ORDER BY rowid"  # lists of equal time are shown in this order
        connection.execute(
            f"INSERT INTO {target}.{table}({columns}) SELECT {columns} FROM {source}.{table}{order}")


def _settle_links(connection: sqlite3.Connection) -> None:
    """A conversation deleted while the library was away: what hung on it goes or lets go, by its link."""
    for table in (*MOVED, *REBUILT):
        while broken := connection.execute(f"PRAGMA main.foreign_key_check({table})").fetchall():
            links = {row[0]: row for row in connection.execute(f"PRAGMA main.foreign_key_list({table})")}
            for _table, rowid, _parent, link in broken:
                column, on_delete = links[link][3], links[link][6]
                if on_delete == "SET NULL":
                    connection.execute(f"UPDATE main.{table} SET {column} = NULL WHERE rowid = ?", (rowid,))
                else:
                    connection.execute(f"DELETE FROM main.{table} WHERE rowid = ?", (rowid,))
