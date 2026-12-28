"""Read models for the Paper wiki table and a single transaction for its personal note editor."""
from __future__ import annotations

import json
import sqlite3
from dataclasses import asdict, replace
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query
from pydantic import BaseModel, ConfigDict, Field

from ..errors import NotFound
from ..ids import new_id
from ..index.keys import search_key
from ..index.search import fts_query
from ..ingest.pages import spaced
from ..library.names import validate_name
from ..markdown.page import Block, PageDocument, PageMeta, Part, UserParagraph
from ..markdown.text import block_hash
from ..service import KnowledgeService
from ..store.wiki_history import manual_change
from ..wiki.connections import after_user_edit
from ..wiki.edit import _replace_unmarked, new_note_id, note_paragraphs, readable_text, relink
from ..wiki.note_drafts import MAX_BODY
from ..wiki.pages_io import PageChanging, page_path, reindex, rewrite
from ..wiki.quality import wiki_quality
from ..wiki.service import WikiService
from .deps import KbDep, kb_call
from .schemas import KbPage
from .wiki import WikiDep, page_view

router = APIRouter(prefix="/kb/wiki/paper", tags=["paper"], include_in_schema=False)
Section = Literal["concept", "note", "analysis", "folder"]
_SECTIONS = ("concept", "note", "analysis", "folder")
_ID = Annotated[str, Query(min_length=1, max_length=256)]
_Filter = Annotated[str | None, Query(min_length=1, max_length=256)]
_DISPUTES = """
    SELECT d.page_id, d.block_a, d.block_b FROM wiki_discrepancies d
    JOIN notifications n ON n.id=d.notification_id
    JOIN pages p ON p.id=d.page_id
    WHERE n.resolved_at IS NULL AND n.dismissed_at IS NULL AND p.kind NOT IN ('deck','test')
"""
# Saved answers and proposed fixes are references, never inferred from chat prose.
_FIXES = """
    SELECT m.id message_id, m.chat_id, t.title, j.value->>'id' id,
           j.value->>'page_id' page_id, j.value->>'block_id' block_id,
           j.value->>'after' replacement, j.value->>'reason' reason
      FROM chat_messages m JOIN chat_threads t ON t.id=m.chat_id
      JOIN json_each(CASE WHEN json_valid(m.parts) THEN m.parts ELSE '[]' END) j
     WHERE m.role='assistant' AND m.state<>'streaming' AND instr(m.parts, '"wiki_fix"')
       AND j.type='object' AND j.value->>'type'='wiki_fix' AND j.value->>'status'='proposed'
       AND NOT EXISTS (SELECT 1 FROM paper_dismissed_fixes hidden
                       WHERE hidden.message_id=m.id AND hidden.fix_id=j.value->>'id')
"""


class DismissRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    message_id: str = Field(min_length=1, max_length=256)
    fix_id: str = Field(min_length=1, max_length=256)


def _dismiss(kb: KnowledgeService, data: DismissRequest) -> None:
    """Hide a proposal in Wiki without modifying the original answer or its history."""
    with kb.db.write() as db:
        row = db.execute(_FIXES + " AND m.id=? AND j.value->>'id'=?",
                         (data.message_id, data.fix_id)).fetchone()
        if row is None:
            raise NotFound("This suggestion is no longer pending.")
        db.execute(
            "INSERT INTO paper_dismissed_fixes(message_id,fix_id) VALUES (?,?)",
            (data.message_id, data.fix_id),
        )


@router.post("/dismiss")
async def dismiss(kb: KbDep, data: DismissRequest) -> dict[str, bool]:
    await kb_call(_dismiss, kb, data)
    return {"dismissed": True}


def _stats(kb: KnowledgeService) -> dict[str, Any]:
    with kb.db.read() as db:
        return {
            "counts": kb.page_repo.section_counts(),
            "citations": db.execute(
                "SELECT count(*) FROM citations c JOIN pages p ON p.id=c.page_id "
                "WHERE p.kind NOT IN ('deck','test')"
            ).fetchone()[0],
            "disputed": db.execute(f"SELECT count(*) FROM ({_DISPUTES})").fetchone()[0],
            "pending": [row[0] for row in db.execute(f"SELECT DISTINCT page_id FROM ({_FIXES})")],
        }


@router.get("/stats")
async def stats(kb: KbDep) -> dict[str, Any]:
    return await kb_call(_stats, kb)


@router.get("/quality")
async def quality(kb: KbDep) -> dict[str, int]:
    """What the checks left out and what the user corrected: counts only, never text."""
    return asdict(await kb_call(wiki_quality, kb))


def _context(kb: KnowledgeService, page_id: str) -> dict[str, Any]:
    with kb.db.read() as db:
        row = db.execute(
            "SELECT kind FROM pages WHERE id=? AND kind NOT IN ('deck','test')", (page_id,)
        ).fetchone()
        if not row:
            raise NotFound("Page not found.")
        author = db.execute(
            "SELECT author FROM wiki_history WHERE page_id=? ORDER BY version DESC LIMIT 1", (page_id,)
        ).fetchone()
        fixes = [dict(r) for r in db.execute(
            _FIXES + " AND instr(m.parts,?) AND j.value->>'page_id'=?", (page_id, page_id)
        )]
        chats = dict(db.execute(
            "SELECT DISTINCT t.id,t.title FROM chat_threads t JOIN chat_messages m ON m.chat_id=t.id "
            "WHERE m.saved_page_id=?", (page_id,)
        ))
        chats.update({fix["chat_id"]: fix["title"] for fix in fixes})
        return {
            "by": author[0] if author else ("user" if row["kind"] == "note" else "agent"),
            "fixes": fixes,
            "chats": [{"id": key, "title": title} for key, title in chats.items()],
            "disputed": [block for r in db.execute(_DISPUTES + " AND d.page_id=?", (page_id,))
                         for block in (r["block_a"], r["block_b"])],
            "sources": [dict(r) for r in db.execute(
                "SELECT m.id,m.title,m.kind,d.year FROM page_sources s JOIN materials m "
                "ON m.id=s.material_id LEFT JOIN material_publications d ON d.material_id=m.id "
                "WHERE s.page_id=? ORDER BY m.title COLLATE NOCASE,m.id", (page_id,)
            )],
        }


@router.get("/context")
async def context(kb: KbDep, page_id: _ID) -> dict[str, Any]:
    return await kb_call(_context, kb, page_id)


def _lookups(db: sqlite3.Connection, query: str) -> set[str]:
    folded = search_key(query)
    matches = {r[0] for r in db.execute(
        "SELECT page_id FROM search_labels WHERE page_id IS NOT NULL AND instr(folded,?)", (folded,)
    )}
    if expression := fts_query(query.replace("ё", "е").replace("Ё", "Е")):
        matches.update(r[0] for r in db.execute(
            "SELECT DISTINCT b.page_id FROM blocks_fts JOIN blocks b ON b.rowid=blocks_fts.rowid "
            "WHERE blocks_fts MATCH ?", (expression,)
        ))
    return matches


_ROWS = """
    SELECT p.id,p.kind,p.title,
           coalesce((SELECT h.at FROM wiki_history h WHERE h.page_id=p.id
                     ORDER BY h.version DESC LIMIT 1),p.indexed_at) updated,
           coalesce((SELECT h.author FROM wiki_history h WHERE h.page_id=p.id
                     ORDER BY h.version DESC LIMIT 1),
                    CASE p.kind WHEN 'note' THEN 'user' ELSE 'agent' END) AS author,
           (SELECT substr(b.text,1,320) FROM blocks b WHERE b.page_id=p.id
            ORDER BY b.ordinal LIMIT 1) summary,
           (SELECT count(*) FROM page_sources s WHERE s.page_id=p.id) sources,
           (SELECT count(DISTINCT e.dst_id) FROM edges e WHERE e.src_kind='page'
            AND e.src_id=p.id AND e.dst_kind='page') links
      FROM pages p WHERE p.kind=?
"""


def _catalog(kb: KnowledgeService, kind: Section | None, query: str, material_id: str | None,
             after: str | None, limit: int, page_id: str | None = None,
             selection: bool = False) -> list[dict[str, Any]]:
    """Seek through the section index. Fetch summaries only for rows on the requested screen."""
    with kb.db.read() as db:
        sections: tuple[str, ...] = (kind,) if kind else _SECTIONS
        cursor = None
        if after:
            cursor = db.execute("SELECT kind,title FROM pages WHERE id=?", (after,)).fetchone()
            if cursor is None or cursor[0] not in sections:
                raise PageChanging("The page list changed. Refresh and try again.")
            sections = sections[sections.index(cursor[0]):]
        wanted = _lookups(db, query) if query else None
        if material_id:
            cited = {r[0] for r in db.execute(
                "SELECT page_id FROM page_sources WHERE material_id=?", (material_id,)
            )}
            wanted = cited if wanted is None else wanted & cited
        if wanted is not None and not wanted:
            return []
        match_json = json.dumps(list(wanted)) if wanted else None
        columns = "SELECT p.id,p.title FROM pages p WHERE p.kind=?" if selection else _ROWS
        results: list[dict[str, Any]] = []
        for section in sections:
            values: list[Any] = [section]
            where = ""
            if cursor:
                where += " AND (p.title COLLATE NOCASE,p.id)>(?,?)"
                values.extend((cursor[1], after))
                cursor = None
            if page_id:
                where += " AND p.id=?"
                values.append(page_id)
            if match_json is not None:
                # A JSON array binds even when a short search matches more than 999 IDs.
                where += " AND p.id IN (SELECT value FROM json_each(?))"
                values.append(match_json)
            values.append(limit - len(results))
            for row in db.execute(columns + where + " ORDER BY p.title COLLATE NOCASE,p.id LIMIT ?", values):
                entry = dict(row)
                if not selection:
                    entry["summary"] = readable_text(row["summary"] or "")[:200]
                results.append(entry)
            if len(results) >= limit:
                break
        return results


@router.get("")
async def catalog(kb: KbDep, kind: Section | None = None,
                  q: Annotated[str, Query(max_length=500)] = "",
                  material_id: _Filter = None, after: _Filter = None, page_id: _Filter = None,
                  limit: Annotated[int, Query(ge=1, le=101)] = 50) -> list[dict[str, Any]]:
    return await kb_call(_catalog, kb, kind, q.strip(), material_id, after, limit, page_id)


@router.get("/selection")
async def selection(kb: KbDep, kind: Section | None = None,
                    q: Annotated[str, Query(max_length=500)] = "",
                    material_id: _Filter = None, after: _Filter = None) -> list[dict[str, Any]]:
    """Names for Select All. Never read or serialize the off-screen page bodies."""
    return await kb_call(_catalog, kb, kind, q.strip(), material_id, after, 1001, None, True)


class NoteRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(min_length=1, max_length=200)
    body: str = Field(min_length=1, max_length=MAX_BODY)


class EditRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    page_id: str = Field(min_length=1, max_length=256)
    expected: dict[str, str]
    body: str = Field(max_length=MAX_BODY)


def _create(wiki: WikiService, data: NoteRequest) -> KbPage:
    page_id = new_id("pg")
    title = validate_name(data.title)
    language = wiki.ingest.settings().language
    blocks = [Block.create(new_note_id(), "user_note", text, owner="user")
              for text in note_paragraphs(data.body)]
    meta = PageMeta(skaz_id=page_id, kind="note", title=title, language=language)
    with wiki.write_lock, manual_change():
        wiki.kb.create_page(PageDocument(meta, spaced(blocks)))
        after_user_edit(wiki.kb.db, page_id, set())
        wiki._refresh_index()
    return page_view(wiki._edited(page_id))


@router.post("/note", status_code=201)
async def create_note(wiki: WikiDep, data: NoteRequest) -> KbPage:
    return await kb_call(_create, wiki, data)


def _replace_notes(document: PageDocument, data: EditRequest) -> PageDocument:
    if document.meta.skaz_id != data.page_id or document.meta.kind not in _SECTIONS:
        raise PageChanging("The page changed. Reopen it before editing.")
    notes = [entry.item for entry in document.entries()
             if isinstance(entry.item, UserParagraph)
             or (entry.item.kind == "user_note" and entry.item.owner == "user")]
    now = {b.id: block_hash(b.text) if isinstance(b, UserParagraph) else block_hash(b.body) for b in notes}
    if now != data.expected:
        raise PageChanging("Your note changed. Copy your edits and reopen the page to compare.")
    paragraphs = note_paragraphs(data.body) if data.body.strip() else []
    # Apply unmarked edits from the end so deleting one does not renumber the rest.
    edits: dict[str, Block | None] = {}
    for i in reversed(range(len(notes))):
        old = notes[i]
        text = paragraphs[i] if i < len(paragraphs) else None
        if isinstance(old, UserParagraph):
            document = _replace_unmarked(document, old.ordinal, text, keep_links=True)
        elif text is None:
            edits[old.id] = None
        else:
            body = relink(old.body, text)
            if body != old.body:
                edits[old.id] = replace(old, body=body, raw=None).remarked(owner="user")
    parts: list[Part] = []
    for part in document.parts:
        if isinstance(part, Block) and part.id in edits:
            if updated := edits[part.id]:
                parts.append(updated)
        else:
            parts.append(part)
    parts.extend(Block.create(new_note_id(), "user_note", text, owner="user")
                 for text in paragraphs[len(notes):])
    return replace(document, parts=spaced(parts))


def _edit(wiki: WikiService, data: EditRequest) -> KbPage:
    def commit() -> None:
        kb = wiki.kb
        library, path = page_path(kb, data.page_id)
        rewrite(library, path, lambda document: _replace_notes(document, data))
        reindex(kb, library, path)

    # Reuse the same lock, history and connection bookkeeping as the single-block editor.
    return page_view(wiki._user_edit(data.page_id, commit))


@router.put("/note")
async def edit_note(wiki: WikiDep, data: EditRequest) -> KbPage:
    return await kb_call(_edit, wiki, data)
