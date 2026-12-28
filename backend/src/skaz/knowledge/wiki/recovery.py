"""Short-lived page copies and the independent, durable choice not to regenerate a concept."""
from __future__ import annotations

import base64
import hashlib
import json
import sqlite3
import zlib
from collections import defaultdict
from collections.abc import Callable
from dataclasses import dataclass, replace
from pathlib import Path
from typing import TYPE_CHECKING, Any
from uuid import uuid4

from ..errors import KnowledgeError, NotFound
from ..ingest.protocols import TextLayer
from ..ingest.sources import load_source
from ..library.changes import FileChange
from ..library.fsio import fsync_dir, rename_exclusive
from ..markdown.page import Block, PageDocument, parse_page, render_page
from ..markdown.text import match_key, name_key
from ..service import KnowledgeService
from .history import unavailable_blocks
from .move import relink_document, source_ref
from .nav import refresh_concept_nav
from .pages_io import PageChanging, is_user_part, page_path, reindex
from .retract import retract_material, retract_unquoted

if TYPE_CHECKING:
    from .page_ops import PageDeletePlan

_HISTORY = "version,at,author,summary,added,removed,sha,materials,snapshot"


@dataclass(frozen=True)
class DeletedPage:
    undo_id: str
    title: str


def expire(kb: KnowledgeService) -> None:
    with kb.db.write() as conn:
        conn.execute("DELETE FROM wiki_deleted WHERE deleted_at <= unixepoch() - 30*86400")


def recent(kb: KnowledgeService) -> list[DeletedPage]:
    expire(kb)
    with kb.db.read() as conn:
        return [DeletedPage(*row) for row in conn.execute(
            "SELECT undo_id,title FROM wiki_deleted WHERE library_id=? AND merged_into IS NULL "
            "ORDER BY deleted_at DESC,rowid DESC",
            (kb.require().library_id,))]


def _move_disputes(conn: sqlite3.Connection, ids: list[str], into: str) -> None:
    if not ids:
        return
    rows = json.dumps(ids)
    conn.execute("UPDATE wiki_discrepancies SET page_id=? WHERE id IN (SELECT value FROM json_each(?))",
                 (into, rows))
    conn.execute(
        "UPDATE notifications SET payload=json_set(payload,'$.page_id',?), "
        "subject=json_set(subject,'$.id',?) WHERE id IN "
        "(SELECT notification_id FROM wiki_discrepancies WHERE id IN (SELECT value FROM json_each(?)))",
        (into, into, rows))


def remember(kb: KnowledgeService, plan: PageDeletePlan) -> str:
    library = kb.require()
    key = uuid4().hex
    page = plan.page
    text = plan.original.decode()
    document = parse_page(text)
    if document.meta.skaz_id != page.id or document.meta.kind != page.kind:
        raise PageChanging("A different page now occupies this file. Rescan the library.")
    sources = set(document.meta.sources) | {c.material_id for b in document.blocks() for c in b.cites}
    paths = {mid: record.source_file.removesuffix(".md") for mid in sources
             if (record := kb.material_repo.get(mid))}
    with kb.db.write() as conn:
        # The live history table is pruned on a scan. Keep the exact snapshots with the page instead.
        versions = [[*row[:-1], base64.b64encode(row[-1]).decode()] for row in conn.execute(
            f"SELECT {_HISTORY} FROM wiki_history WHERE page_id=?", (page.id,))]
        links = [(item.ref.id, item.ref.title, library.relative(item.path), item.original.decode(),
                  hashlib.sha256(item.text.encode()).hexdigest()) for item in plan.linking]
        data = {"text": text, "file": plan.path.name, "versions": versions, "links": links, "paths": paths}
        if plan.merged_into:
            merged = parse_page(plan.linking[0].text).meta
            names = {name_key(n) for n in (merged.title, merged.original, *merged.aliases) if n}
            conn.executemany("INSERT INTO wiki_merged_names VALUES(?,?,?,?)",
                             ((library.library_id, plan.merged_into, name, key) for name in names))
            disputes = [row[0] for row in conn.execute(
                "SELECT id FROM wiki_discrepancies WHERE page_id=?", (page.id,))]
            _move_disputes(conn, disputes, plan.merged_into)
            data["disputes"] = disputes
        elif page.kind == "concept":
            names = {match_key(name) for name in (page.title, document.meta.title, document.meta.original,
                                                  *document.meta.aliases) if name}
            others = {match_key(name) for row in conn.execute(
                "SELECT p.title,p.original,a.alias FROM pages p LEFT JOIN aliases a ON a.page_id=p.id "
                "WHERE p.kind='concept' AND p.id<>?", (page.id,)) for name in row if name}
            conn.executemany("INSERT INTO wiki_suppressed VALUES(?,?,?,?,?)",
                             ((library.library_id, mid, name, key, name in others)
                              for mid in sources for name in names))
        conn.execute("INSERT INTO wiki_deleted VALUES(?,?,?,?,unixepoch(),?,?)",
                     (key, library.library_id, page.id, page.title,
                      zlib.compress(json.dumps(data, ensure_ascii=False).encode()), plan.merged_into))
    return key


def _current(kb: KnowledgeService, layer: TextLayer, doc: PageDocument,
             paths: dict[str, str], warnings: list[str]) -> PageDocument:
    """Use the same split of repeated evidence and the same exclusions as live pages."""
    missing = set()
    removed: set[str] = set()
    original = doc
    for mid in set(doc.meta.sources) | {c.material_id for b in doc.blocks() for c in b.cites}:
        record = kb.material_repo.get(mid)
        old = paths.get(mid)
        if not record:
            missing.add(mid)
            doc, result = retract_material(doc, mid, old.rpartition("/")[0] if old else None)
        else:
            try:
                source = load_source(kb.require(), mid, record.rel_dir, layer)
            except (OSError, KnowledgeError, ValueError) as error:
                raise PageChanging(f"Could not check “{record.title}”. Please retry later.") from error
            visible = source.by_seg()
            text = defaultdict(str, {seg: part.text for seg, part in visible.items()})
            doc, result = retract_unquoted(doc, mid, text.__getitem__)
            # Older citations may name a fragment without quoting it.
            removed.update(b.id for b in doc.blocks() if not is_user_part(b)
                           and any(c.material_id == mid and c.seg not in visible for c in b.cites))
            if old and old != record.source_file.removesuffix(".md"):
                doc = relink_document(doc, source_ref(kb.require(), source.files), old)
        removed.update(result.removed)
    if removed or missing:
        warnings.append("Statements from missing materials or unavailable passages were left out.")
        doc = replace(doc, parts=[p for p in doc.parts if not (
            isinstance(p, Block) and not is_user_part(p)
            and (p.id in removed or any(f"[[#^{key}|" in p.body for key in removed)))])
    if original.meta.kind == "concept" and (missing or doc != original):
        cited = {c.material_id for b in doc.blocks() for c in b.cites}
        doc = refresh_concept_nav(kb, doc, exclude=missing | (set(doc.meta.sources) - cited))
    return doc


def restore(kb: KnowledgeService, key: str, layer: TextLayer, *, merge: bool = False) -> list[str]:
    library = kb.require()
    expire(kb)
    with kb.db.read() as conn:
        row = conn.execute("SELECT page_id,title,snapshot FROM wiki_deleted "
                           "WHERE library_id=? AND undo_id=? AND (merged_into IS NOT NULL)=?",
                           (library.library_id, key, merge)).fetchone()
    if not row:
        if merge:
            raise NotFound("This merge can no longer be undone.")
        raise NotFound("This page has already been restored or its 30 days have passed.")
    page_id, title, payload = row
    data = json.loads(zlib.decompress(payload))
    return _restore_copy(kb, key, layer, page_id, title, data, merge=merge)


def restore_chat(kb: KnowledgeService, layer: TextLayer, page_id: str, key: str | None,
                 rel: str, files: dict[str, tuple[bytes | None, str | None]],
                 settle: Callable[[], None]) -> None:
    """Under the wiki lock, use the same journal even for older, file-only cards."""
    library = kb.require()
    original, after = files.get(rel, (None, None))
    if not original or after is not None:
        raise PageChanging("No matching deleted page.")
    meta = parse_page(original.decode()).meta
    if meta.skaz_id != page_id or library.relative(library.page_directory(meta.kind) / Path(rel).name) != rel:
        raise PageChanging("The page has moved.")
    with kb.db.read() as conn:
        row = conn.execute(
            "SELECT undo_id,snapshot,merged_into,deleted_at > unixepoch()-30*86400 "
            "FROM wiki_deleted WHERE library_id=? AND page_id=? ORDER BY rowid DESC LIMIT 1",
            (library.library_id, page_id)).fetchone()
    if row:
        if row[2] is not None or (key and row[0] != key):
            raise PageChanging("The page was deleted again.")
        key = row[0]
    if row and row[3]:
        data = json.loads(zlib.decompress(row[1]))
        if data["text"].encode() != original or data["file"] != Path(rel).name:
            raise PageChanging("The stored page has changed.")
    else:
        links = []
        for name, (before, expected) in files.items():
            if name == rel or before is None or hashlib.sha256(before).hexdigest() == expected:
                continue
            linked = parse_page(before.decode()).meta
            links.append((linked.skaz_id, linked.title, name, before.decode(), expected))
        data = {"text": original.decode(), "file": Path(rel).name, "versions": [],
                "paths": {}, "links": links}
    _restore_copy(kb, key or "", layer, page_id, meta.title, data, settle=settle)


def _restore_copy(kb: KnowledgeService, key: str, layer: TextLayer, page_id: str, title: str,
                  data: dict[str, Any], *, merge: bool = False,
                  settle: Callable[[], None] | None = None) -> list[str]:
    library = kb.require()
    document = parse_page(data["text"])
    directory = library.page_directory(document.meta.kind)
    path = directory / Path(data["file"]).name
    directory.mkdir(parents=True, exist_ok=True)
    if kb.page_repo.get(page_id) or any(name_key(p.name) == name_key(path.name) for p in directory.iterdir()):
        raise PageChanging(f"Another page has the name “{title}”. Rename it before bringing this one back.")
    warnings: list[str] = []
    checked = _current(kb, layer, document, data["paths"], warnings)
    if merge and checked != document:
        raise PageChanging("The sources changed after the merge. Both pages were left as they were.")
    # A card promises an exact undo. Never republish unavailable evidence, even in history.
    if settle and (warnings or checked != document):
        raise PageChanging("Sources changed after the deletion. The page was left deleted.")
    document = checked
    change = FileChange(library, kb.db)
    restored = data["text"] if settle else render_page(document)
    staged = change.publish(path, restored.encode())
    links: list[tuple[Path, bytes, str]] = []
    for pid, label, rel, before, expected in data["links"]:
        try:
            _, other = page_path(kb, pid)
            current = other.read_bytes()
            if library.relative(other) != rel or hashlib.sha256(current).hexdigest() != expected:
                raise PageChanging("Link changed.")
        except (KnowledgeError, OSError) as error:
            if merge:
                raise PageChanging(f"“{label}” changed or went missing after the merge. "
                                   "The merge was not undone.") from error
            if settle:
                raise PageChanging("A linking page changed after the deletion.") from error
            warnings.append(f"Links in “{label}” could not be restored. That page changed or is missing.")
            continue
        # Unlinking a page can remove an entire cited block. Only check the blocks we'd put back.
        now = {block.id: block for block in parse_page(current.decode()).blocks()}
        changed = (b for b in parse_page(before).blocks() if now.get(b.id) != b)
        if unavailable_blocks(kb, changed):
            if merge:
                raise PageChanging(f"Sources for “{label}” changed. The merge was not undone.")
            if settle:
                raise PageChanging("A linking page references unavailable passages.")
            warnings.append(f"Links in “{label}” used unavailable passages and could not be restored.")
            continue
        change.rewrite(other, current, before.encode())
        links.append((other, current, before))
    with change.protect():
        change.prepare()
        try:
            rename_exclusive(staged, path)
        except FileExistsError as error:
            raise PageChanging(f"Another page took the name “{title}”.") from error
        fsync_dir(directory)
        for other, current, before in links:
            if not library.rewrite_page(other, current, before):
                raise PageChanging(f"“{other.stem}” changed during recovery. Please retry.")
        with change.transaction(), kb.db.write() as conn:
            conn.executemany(
                f"INSERT INTO wiki_history(page_id,{_HISTORY}) VALUES(?,?,?,?,?,?,?,?,?,?)",
                ((page_id, *v[:-1], base64.b64decode(v[-1])) for v in data["versions"]))
            if merge:
                _move_disputes(conn, data["disputes"], page_id)
                conn.execute("INSERT OR IGNORE INTO graph_dirty SELECT source FROM graph_refs "
                             "WHERE title_key IN (SELECT name FROM wiki_merged_names WHERE undo_id=?)",
                             (key,))
                conn.execute("DELETE FROM wiki_merged_names WHERE undo_id=?", (key,))
            reindex(kb, library, path, expected=restored)
            for other, _, before in links:
                reindex(kb, library, other, expected=before)
            conn.execute("DELETE FROM wiki_suppressed WHERE undo_id=?", (key,))
            conn.execute("DELETE FROM wiki_deleted WHERE undo_id=?", (key,))
            if settle:
                settle()
    return warnings
