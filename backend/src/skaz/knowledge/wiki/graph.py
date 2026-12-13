"""Graph edges (table ``edges``) and the graph view (decision 5, API-B2 §2.5).

Edges are derived from the page index — every wikilink from one page to
another is a ``link``; a link inside an agent ``connection`` statement (not the
code-written navigation blocks) is a ``connection``. Dirty pages carry their own
outgoing links, including unresolved ones. Rename and removal also invalidate
links written on other pages that use the affected path or title.
"""

from __future__ import annotations

import hashlib
import re
import sqlite3
from collections import defaultdict
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from itertools import chain

from ..ingest.pages import NAV_CONCEPTS_ID, NAV_FOLDERS_ID, NAV_RELATED_ID
from ..markdown.text import name_key
from ..store.database import KnowledgeDatabase

_WIKILINK = re.compile(r"\[\[([^\]|#\n]*)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]")
NAV_IDS = frozenset({NAV_CONCEPTS_ID, NAV_FOLDERS_ID, NAV_RELATED_ID})
#: A node is a hub (labelled at rest) from this degree on, or when among the best-connected tenth.
HUB_DEGREE = 6
MIN_HUB_DEGREE = 3


@dataclass(frozen=True)
class Edge:
    source: str
    target: str
    kind: str
    page_id: str | None
    block_id: str | None


@dataclass(frozen=True)
class Node:
    id: str
    kind: str
    title: str
    folder_ids: tuple[str, ...]
    degree: int
    hub: bool


@dataclass(frozen=True)
class Graph:
    nodes: list[Node]
    edges: list[tuple[Edge, bool]]


def link_targets(text: str) -> list[str]:
    """Wikilink targets in a block (paths without ``.md`` or bare names), in order."""
    return [match.group(1).strip() for match in _WIKILINK.finditer(text) if match.group(1).strip()]


def _references(connection: sqlite3.Connection) -> Iterator[tuple[str, str, str, str, str, int]]:
    """Only changed pages need their blocks parsed. Keep the first link of each kind."""
    for source, block_id, kind, text, ordinal in connection.execute(
        "SELECT d.page_id,b.block_id,b.kind,b.text,b.ordinal FROM graph_dirty d "
        "CROSS JOIN blocks b ON b.page_id=d.page_id ORDER BY d.page_id,b.ordinal"
    ):
        role = "connection" if kind == "connection" and block_id not in NAV_IDS else "link"
        for target in link_targets(text):
            yield source, target, name_key(target.rsplit("/", 1)[-1]), role, block_id, ordinal


def _refresh_names(connection: sqlite3.Connection) -> None:
    """Compare the namespace before and after the entire batch, including old names on deletion."""
    initial = connection.execute("SELECT 1 FROM graph_names LIMIT 1").fetchone() is None
    changed_paths: set[str] = set()
    changed_titles: set[str] = set()
    removed: list[tuple[str]] = []
    names: list[tuple[str, str, str | None]] = []
    for page_id, old_path, old_title, rel_path, title, kind in connection.execute(
        "SELECT d.page_id,n.path,n.title_key,p.rel_path,p.title,p.kind FROM graph_dirty d "
        "LEFT JOIN graph_names n ON n.page_id=d.page_id LEFT JOIN pages p ON p.id=d.page_id"
    ):
        path = rel_path.removesuffix(".md") if rel_path is not None else None
        key = name_key(title) if title is not None and kind not in ("deck", "test") else None
        if (path, key) == (old_path, old_title):
            continue
        if not initial and path != old_path:
            changed_paths.update(x for x in (old_path, path) if x is not None)
        if not initial and key != old_title:
            changed_titles.update(x for x in (old_title, key) if x is not None)
        if path is not None:
            names.append((page_id, path, key))
        else:
            removed.append((page_id,))

    connection.executemany("DELETE FROM graph_names WHERE page_id=?", removed)
    connection.executemany("INSERT OR REPLACE INTO graph_names VALUES (?,?,?)", names)
    connection.executemany(
        "INSERT OR IGNORE INTO graph_dirty SELECT source FROM graph_refs WHERE target=?",
        ((path,) for path in changed_paths),
    )
    connection.executemany(
        "INSERT OR IGNORE INTO graph_dirty SELECT source FROM graph_refs WHERE title_key=?",
        ((key,) for key in changed_titles),
    )


def _refresh_edges(connection: sqlite3.Connection, force: bool) -> None:
    if force:
        connection.execute("DELETE FROM edges WHERE src_kind='page' AND dst_kind='page'")
        connection.execute("DELETE FROM graph_names")
        connection.execute("DELETE FROM graph_refs")
        connection.execute("INSERT OR IGNORE INTO graph_dirty SELECT id FROM pages")
    connection.execute("DELETE FROM graph_refs WHERE source IN graph_dirty")
    connection.executemany(
        "INSERT OR IGNORE INTO graph_refs(source,target,title_key,kind,block_id,ordinal) "
        "VALUES (?,?,?,?,?,?)",
        _references(connection),
    )
    # Only now add sources affected indirectly. Their saved references are still current.
    _refresh_names(connection)
    connection.execute(
        "DELETE FROM edges WHERE src_kind='page' AND src_id IN graph_dirty AND dst_kind='page'"
    )
    # Path wins over title, including a path to a study page. Several targets can resolve to
    # the same page. Inserting in block order preserves the first citation for each edge kind.
    connection.execute("""
        WITH resolved AS MATERIALIZED (
            SELECT r.source,r.kind,r.block_id,r.ordinal,
                coalesce((SELECT page_id FROM graph_names WHERE path=r.target),
                         (SELECT min(page_id) FROM graph_names WHERE title_key=r.title_key
                          HAVING count(*)=1)) AS destination
            FROM graph_dirty d CROSS JOIN graph_refs r ON r.source=d.page_id
        )
        INSERT OR IGNORE INTO edges(src_kind,src_id,dst_kind,dst_id,kind,page_id,block_id)
        SELECT 'page',source,'page',destination,kind,source,block_id FROM resolved
        WHERE destination<>source ORDER BY ordinal
    """)
    connection.execute("DELETE FROM graph_dirty")


class GraphIndex:
    def __init__(self, db: KnowledgeDatabase) -> None:
        self.db = db
        #: (the connection's change counter, the signature computed at it).
        self._computed: tuple[int, str] | None = None

    def signature(self) -> str:
        """Changes whenever any indexed page file changes.

        The background tick asks every 2 s: the pages are hashed again only after the index
        changed at all (the database connection's change counter), not on every tick.
        """
        with self.db.read() as connection:
            counter = connection.total_changes
            if self._computed is not None and self._computed[0] == counter:
                return self._computed[1]
            digest = hashlib.sha256()
            for row in connection.execute("SELECT id, file_sha256 FROM pages ORDER BY id"):
                digest.update(f"{row[0]}:{row[1]};".encode())
            self._computed = (counter, digest.hexdigest())
            return self._computed[1]

    def refresh(self, *, force: bool = False) -> bool:
        """Publish a graph update and acknowledge the dirty pages in one transaction."""
        with self.db.read() as connection:
            if not force and connection.execute("SELECT 1 FROM graph_dirty LIMIT 1").fetchone() is None:
                return False
            with self.db.write_rebuildable() as writer:
                _refresh_edges(writer, force)
            return True

    @contextmanager
    def _snapshot(self) -> Iterator[sqlite3.Connection]:
        # The database lock is reentrant. No page write can land between refresh and the read.
        with self.db.read() as connection:
            self.refresh()
            yield connection

    def edges(self) -> list[Edge]:
        with self._snapshot() as connection:
            rows = connection.execute(
                "SELECT src_id, dst_id, kind, page_id, block_id FROM edges WHERE src_kind = 'page' "
                "AND dst_kind = 'page' ORDER BY src_id, dst_id, kind"
            ).fetchall()
        return [Edge(row[0], row[1], row[2], row[3], row[4]) for row in rows]

    def incident(self, page_id: str) -> list[Edge]:
        """Both directions, in the same order as the graph. Avoid scanning unrelated edges."""
        with self._snapshot() as connection:
            rows = connection.execute(
                "SELECT src_id,dst_id,kind,page_id,block_id FROM edges "
                "WHERE src_kind='page' AND dst_kind='page' AND src_id=? UNION ALL "
                "SELECT src_id,dst_id,kind,page_id,block_id FROM edges INDEXED BY edges_by_target "
                "WHERE src_kind='page' AND dst_kind='page' AND dst_id=? AND src_id<>? "
                "ORDER BY src_id,dst_id,kind", (page_id, page_id, page_id)
            )
            return [Edge(*row) for row in rows]

    def read_incident(self, page_id: str) -> list[Edge]:
        """Agent read. Until the next graph refresh, resolve pending changes without publishing them."""
        with self.db.read() as connection:
            if connection.execute("SELECT 1 FROM graph_dirty LIMIT 1").fetchone() is None:
                return self.incident(page_id)  # Same lock. No pending updates to publish.
            page = connection.execute("SELECT rel_path,title FROM pages WHERE id=?", (page_id,)).fetchone()
            if page is None:
                return []
            # A changed name may affect a link from an unchanged page. Re-resolve those links too.
            path, title = page[0].removesuffix(".md"), name_key(page[1])
            paths: dict[str, str] = {}
            titles: dict[str, str | None] = {}
            for item, rel_path, label, kind in connection.execute("SELECT id,rel_path,title,kind FROM pages"):
                paths[rel_path.removesuffix(".md")] = item
                if kind not in ("deck", "test"):
                    key = name_key(label)
                    titles[key] = None if key in titles else item
            saved = connection.execute(
                "SELECT source,target,title_key,kind,block_id,ordinal FROM graph_refs "
                "WHERE source NOT IN graph_dirty AND (source=? OR target=? OR title_key=?)",
                (page_id, path, title),
            )
            result: dict[tuple[str, str, str], Edge] = {}
            for source, target, key, role, block, _ in chain(saved, _references(connection)):
                dest = paths.get(target) or titles.get(key)
                if dest and source != dest and page_id in (source, dest):
                    result.setdefault((source, dest, role), Edge(source, dest, role, source, block))
            return [result[key] for key in sorted(result)]

    def graph(self, folder_id: str | None = None) -> Graph:
        with self.db.read() as connection:
            edges = self.edges()
            pages = connection.execute(
                # Decks and tests are study material, not knowledge pages: not in the graph (0.3.1 S).
                "SELECT id, kind, title FROM pages WHERE kind NOT IN ('deck', 'test') "
                "ORDER BY title COLLATE NOCASE"
            ).fetchall()
            folders: dict[str, list[str]] = defaultdict(list)
            for row in connection.execute("SELECT page_id, folder_id FROM page_folders ORDER BY rowid"):
                folders[row[0]].append(row[1])
        included = {row["id"] for row in pages if folder_id is None or folder_id in folders[row["id"]]}
        kept = [edge for edge in edges if edge.source in included and edge.target in included]
        degree: dict[str, set[str]] = defaultdict(set)
        for edge in kept:
            degree[edge.source].add(edge.target)
            degree[edge.target].add(edge.source)
        degrees = sorted((len(neighbours) for neighbours in degree.values()), reverse=True)
        top = degrees[max(len(degrees) // 10 - 1, 0)] if degrees else 0
        nodes = []
        for row in pages:
            if row["id"] not in included:
                continue
            count = len(degree[row["id"]])
            hub = count >= HUB_DEGREE or (count >= MIN_HUB_DEGREE and count >= top)
            nodes.append(Node(row["id"], row["kind"], row["title"], tuple(folders[row["id"]]), count, hub))
        return Graph(
            nodes, [(edge, not set(folders[edge.source]) & set(folders[edge.target])) for edge in kept]
        )

    def neighbours(self, page_id: str) -> tuple[list[str], list[str]]:
        """(related, mentioned_in): pages it links/connects to; pages linking here that aren't related."""
        return self.classify(self.incident(page_id), page_id)

    @staticmethod
    def classify(edges: Iterable[Edge], page_id: str) -> tuple[list[str], list[str]]:
        related: dict[str, None] = {}
        mentioned: dict[str, None] = {}
        for edge in edges:
            if edge.source == page_id:
                related.setdefault(edge.target, None)
            elif edge.target == page_id:
                if edge.kind == "connection":
                    related.setdefault(edge.source, None)
                else:
                    mentioned.setdefault(edge.source, None)
        return list(related), [item for item in mentioned if item not in related]

    def connected(self, page_id: str, other: str) -> bool:
        with self._snapshot() as connection:
            return any(
                connection.execute(
                    "SELECT 1 FROM edges WHERE src_kind='page' AND src_id=? AND dst_kind='page' "
                    "AND dst_id=? AND kind='connection'", pair
                ).fetchone() is not None
                for pair in ((page_id, other), (other, page_id))
            )
