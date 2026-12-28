"""What the wikilinks of a page's blocks point at (QA C1/C2): another page, a material, or nothing.

The page shows block text without the raw ``[[…]]``; a link the reader can follow needs the
target resolved the same way the graph does it (``graph._refresh_edges``): by the path
inside the library, then — for a link typed by hand — by a page title that is unique.
Material links (``[[Materials/<Folder>/<Title>/<File>|…]]``) resolve to the material whose
folder holds that file. Citation links (``#^seg-N``) are not listed: the citations are the
block's footnotes.
"""

from __future__ import annotations

import json
import re
import sqlite3
from collections import defaultdict
from collections.abc import Iterable
from dataclasses import dataclass

from ..library.layout import LEGACY_STUDY_FOLDERS, STUDY_DIR, STUDY_KINDS
from ..markdown.text import name_key
from ..store.database import KnowledgeDatabase
from ..store.wiki_choices import merged_names
from .graph import GraphIndex

#: ``Wiki/Decks/`` → ``Study/Decks/``: where a link written before 0.4.0 points now.
_MOVED_FOLDERS = tuple((f"{folder}/", f"{STUDY_DIR}/{folder.split('/', 1)[1]}/")
                       for folder in LEGACY_STUDY_FOLDERS)
_LINK = re.compile(r"\[\[([^\]|#\n]*)(#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]")


@dataclass(frozen=True)
class LinkView:
    #: The link target as written (path without ``.md``, no ``#anchor``, no label).
    target: str
    page_id: str | None = None
    page_kind: str | None = None
    page_title: str | None = None
    material_id: str | None = None


def block_link_targets(text: str) -> list[str]:
    """Distinct non-citation link targets of a block, in order."""
    found: dict[str, None] = {}
    for match in _LINK.finditer(text):
        target, anchor = match.group(1).strip(), match.group(2) or ""
        if target and not anchor.startswith("#^seg-"):
            found.setdefault(target, None)
    return list(found)


def _page_links(connection: sqlite3.Connection, targets: set[str]) -> list[sqlite3.Row]:
    paths = targets | {new + path[len(old):] for old, new in _MOVED_FOLDERS
                       for path in targets if path.startswith(old)}
    names = {name_key(path.rsplit("/", 1)[-1]) for path in targets if not path.startswith("Materials/")}
    return connection.execute(
        "SELECT id,kind,title,rel_path FROM pages WHERE id IN ("
        "SELECT page_id FROM graph_names WHERE path IN (SELECT value FROM json_each(?)) UNION "
        "SELECT page_id FROM graph_names WHERE title_key IN (SELECT value FROM json_each(?)))",
        (json.dumps(list(paths)), json.dumps(list(names))),
    ).fetchall()


def _materials(connection: sqlite3.Connection, targets: set[str] | None) -> list[sqlite3.Row]:
    if targets is not None:
        paths = {path for path in targets if path.startswith("Materials/")}
        if not paths:
            return []
        folders = {path.rsplit("/", 1)[0] for path in paths}
        rows = connection.execute(
            "SELECT id,rel_dir FROM materials WHERE rel_dir IN (SELECT value FROM json_each(?))",
            (json.dumps(list(paths | folders)),),
        ).fetchall()
        exact = {row["rel_dir"] for row in rows}
        if all(path in exact or path.rsplit("/", 1)[0] in exact for path in paths):
            return rows
    # Hand-typed material links can differ from the indexed name in case or Unicode composition.
    return connection.execute("SELECT id,rel_dir FROM materials").fetchall()


class LinkResolver:
    def __init__(self, db: KnowledgeDatabase, *, targets: set[str] | None = None) -> None:
        with db.read() as connection:
            if targets is None:
                pages = connection.execute("SELECT id, kind, title, rel_path FROM pages").fetchall()
            else:
                GraphIndex(db).refresh()
                pages = _page_links(connection, targets)
            materials = _materials(connection, targets)
            keys = [name_key(t.rsplit("/", 1)[-1]) for t in targets] if targets is not None else None
            merged = merged_names(connection, keys)
        self._merged = {row["name"]: row for row in merged}
        self._by_path = {row["rel_path"].removesuffix(".md"): row for row in pages}
        titles: dict[str, list[sqlite3.Row]] = defaultdict(list)
        for row in pages:
            if row["kind"] not in STUDY_KINDS:  # a name means the wiki page, never a deck called the same
                titles[name_key(row["title"])].append(row)
        self._by_title = {key: rows[0] for key, rows in titles.items() if len(rows) == 1}
        self._materials = {name_key(row["rel_dir"]): row["id"] for row in materials}

    def resolve(self, target: str) -> LinkView:
        page = self._by_path.get(target)
        for old, new in _MOVED_FOLDERS:  # a link written before decks and tests left the wiki (N4-7)
            if page is None and target.startswith(old):
                page = self._by_path.get(new + target[len(old):])
        if page is None and target.startswith("Materials/"):
            folder = target.rsplit("/", 1)[0]
            material = self._materials.get(name_key(folder)) or self._materials.get(name_key(target))
            return LinkView(target, material_id=material)
        if page is None:
            name = target.rsplit("/", 1)[-1]
            page = self._by_title.get(name_key(name)) or self._merged.get(name_key(name))
        if page is None:
            return LinkView(target)
        return LinkView(target, page_id=page["id"], page_kind=page["kind"], page_title=page["title"])

    def links(self, text: str) -> list[LinkView]:
        return [self.resolve(target) for target in block_link_targets(text)]

    def for_blocks(self, items: Iterable[tuple[str, str]]) -> dict[str, list[LinkView]]:
        """``{block_id: links}`` for ``(block_id, text)`` pairs; blocks without links are left out."""
        out: dict[str, list[LinkView]] = {}
        for block_id, text in items:
            found = self.links(text)
            if found:
                out[block_id] = found
        return out
