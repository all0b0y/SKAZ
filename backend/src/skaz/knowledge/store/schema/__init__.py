"""Schema registry: every area owns a module with ``NAME``, ``VERSION`` and ``SQL``.

Modules apply in registry order. A fresh database runs ``SQL`` (idempotent
``CREATE … IF NOT EXISTS``) and records ``VERSION``. An existing database at a
lower version runs the module's ``UPGRADES[v]`` for every ``v`` above the
stored version, in order; a missing step or a database newer than this build
is refused rather than guessed. Areas add their module to ``MODULES`` (one
line, append-only) and never edit another area's module.
"""
from __future__ import annotations

import sqlite3
from collections.abc import Callable, Mapping, Sequence
from typing import Protocol

from . import (
    agent_sessions,
    agent_usage,
    areas,
    bb_background_jobs,
    bb_chat_adoptions,
    bb_chat_bindings,
    bb_chat_deletions,
    bb_record_owners,
    card_diagrams,
    card_ranges,
    chat_archive,
    chat_branches,
    chat_context,
    chat_context_parts,
    chat_history,
    chat_memory,
    chat_summaries,
    chats,
    citation_removals,
    core,
    decisions,
    explore,
    extensions,
    freshness,
    graph_delta,
    ingest,
    known_libraries,
    library_access,
    library_search,
    lookup,
    maintenance,
    material_activity,
    material_changes,
    paper_reading,
    paper_wiki,
    repeats,
    research,
    science,
    search_rules,
    service,
    speech,
    study,
    study_items,
    study_shelf,
    web_search,
    wiki2,
    wiki_choices,
    wiki_connections,
    wiki_execution,
    wiki_history,
    wiki_retirement,
)


class SchemaModule(Protocol):
    @property
    def NAME(self) -> str: ...
    @property
    def VERSION(self) -> int: ...
    @property
    def SQL(self) -> str: ...


class SchemaError(RuntimeError):
    pass


#: Registry order is application order. Append new area modules at the end.
MODULES: tuple[SchemaModule, ...] = (
    core, service, ingest, decisions, speech, wiki2, chats, study, wiki_execution, wiki_connections,
    web_search, agent_usage, chat_summaries, agent_sessions, study_items, search_rules,
    science,
    explore,
    areas,
    research,
    freshness,
    maintenance,
    repeats,
    study_shelf,
    material_activity,
    extensions,
    library_access,
    card_ranges,
    bb_chat_bindings,
    bb_background_jobs,
    bb_chat_adoptions,
    bb_chat_deletions,
    lookup,
    graph_delta,
    chat_archive,
    wiki_history,
    chat_branches,
    wiki_retirement,
    chat_context_parts,
    paper_reading,
    paper_wiki,
    citation_removals,
    card_diagrams,
    bb_record_owners,
    material_changes,
    chat_history,
    chat_memory,
    wiki_choices,
    library_search,
    chat_context,
    known_libraries,
)

_VERSIONS_SQL = """
CREATE TABLE IF NOT EXISTS schema_versions (
    name    TEXT PRIMARY KEY,
    version INTEGER NOT NULL CHECK (version >= 1)
);
"""


def applied_versions(connection: sqlite3.Connection) -> dict[str, int]:
    connection.executescript(_VERSIONS_SQL)
    return {row[0]: int(row[1]) for row in connection.execute("SELECT name, version FROM schema_versions")}


def apply_schemas(connection: sqlite3.Connection, modules: Sequence[SchemaModule] = MODULES) -> None:
    """Bring every module to its version. Caller commits; DDL errors propagate."""
    library_search.register(connection)
    names = [module.NAME for module in modules]
    if len(set(names)) != len(names):
        raise SchemaError("Schema module names must be unique.")
    current = applied_versions(connection)
    for module in modules:
        stored = current.get(module.NAME)
        # A first v1 or v2 install could commit its table before the version row.
        if stored is None and module is card_diagrams:
            columns = {row[1] for row in connection.execute("PRAGMA table_info(card_diagrams)")}
            if columns and "variant" not in columns:
                fk = connection.execute("PRAGMA foreign_key_list(card_diagrams)").fetchone()
                stored = 1 if fk else 2
        if stored is None:
            connection.executescript(module.SQL)
            if module is material_changes and connection.execute(
                "PRAGMA foreign_key_list(publication_local_review)"
            ).fetchone():
                material_changes._detach_review(connection)
            if module is lookup:
                lookup.backfill(connection)
            if module is chat_history:
                chat_history.backfill(connection)
        elif stored > module.VERSION:
            raise SchemaError(
                f"The knowledge database was written by a newer SKAZ ({module.NAME} v{stored})."
            )
        elif stored < module.VERSION:
            upgrades: Mapping[int, str | Callable[[sqlite3.Connection], None]] = getattr(
                module, "UPGRADES", {})
            for version in range(stored + 1, module.VERSION + 1):
                if version not in upgrades:
                    raise SchemaError(f"No upgrade path for {module.NAME} to v{version}.")
                step = upgrades[version]
                if callable(step):  # an idempotent step (e.g. adds only missing columns, Q1 n78 L-3)
                    step(connection)
                else:
                    connection.executescript(step)
        else:
            continue
        connection.execute(
            "INSERT INTO schema_versions(name, version) VALUES (?, ?) "
            "ON CONFLICT(name) DO UPDATE SET version = excluded.version",
            (module.NAME, module.VERSION),
        )
