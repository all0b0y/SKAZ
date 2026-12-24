"""Small projections for Paper's command palette and focus selector.

Ranked library search and title lookup use the existing FTS indexes. All previews
for a category are fetched together. No library files are opened on the hot path.
"""
from __future__ import annotations

import json
import sqlite3
from time import perf_counter
from typing import Annotated, Any

from fastapi import APIRouter, Query

from ..index.keys import search_key
from ..index.names import label_rows
from ..index.recovery import alternatives
from ..index.search import fts_query
from ..index.search import search as search_index
from ..memory.words import folded
from ..service import KnowledgeService
from ..sources.material_search import search_materials
from ..store.schema.chats import WIKI_STUDY_CHAT_ID
from .deps import KbDep, kb_call
from .folders import folder_view
from .schemas import KbFolder, KbPageRef
from .schemas_chats import KbMentions, KbRef

router = APIRouter(prefix="/kb/paper", tags=["paper"], include_in_schema=False)
_VISIBLE = """t.id<>? AND NOT EXISTS(SELECT 1 FROM chat_archive a WHERE a.chat_id=t.id)
              AND NOT EXISTS(SELECT 1 FROM bb_chat_bindings b
                             WHERE b.chat_id=t.id AND b.archived_at_ms IS NOT NULL)"""
#: Conversations of Explore are found by their words but opened there, not in Chats.
_PLACE = """(SELECT json_extract(b.scope,'$.kind') FROM bb_chat_bindings b WHERE b.chat_id=t.id
              AND json_extract(b.scope,'$.kind') IN ('topic','explore')) AS place,
            (SELECT coalesce(x.merged_into,x.id) FROM bb_chat_bindings b JOIN explore_topics x
              ON x.id=json_extract(b.scope,'$.topic_id') WHERE b.chat_id=t.id) AS topic_id"""
_ORDINARY = """ AND NOT EXISTS(SELECT 1 FROM bb_chat_bindings b WHERE b.chat_id=t.id
              AND json_extract(b.scope,'$.kind') IN ('topic','explore'))
            AND NOT EXISTS(SELECT 1 FROM bb_chat_adoptions a WHERE a.chat_id=t.id
              AND json_extract(a.scope,'$.kind') IN ('topic','explore'))"""


class Mentions(KbMentions):
    folders: list[KbFolder]
    material_meta: dict[str, dict[str, str | int | None]]


def _titles(db: sqlite3.Connection, query: str, limit: int, *, study: bool = False) -> list[sqlite3.Row]:
    active = "NOT EXISTS(SELECT 1 FROM study_shelf s WHERE s.page_id=p.id AND s.archived_at IS NOT NULL)"
    if study:
        active += " AND p.kind IN ('deck','test')"
    if not query:
        return db.execute(f"SELECT p.id,p.title,p.kind FROM pages p WHERE {active} "
                          "ORDER BY p.title COLLATE NOCASE,p.id LIMIT ?", (limit,)).fetchall()
    rows, _ = label_rows(db, search_key(query),
                         "SELECT DISTINCT p.id,p.title,p.kind FROM {} JOIN pages p ON p.id=l.page_id "
                         "WHERE {} AND " + active + " ORDER BY p.title COLLATE NOCASE,p.id LIMIT ?",
                         (limit,))
    return rows


def _chat_titles(db: sqlite3.Connection, query: str, limit: int, *, messages: bool) -> list[sqlite3.Row]:
    words = search_key(query).split()
    # Do not hand a SQLite connection a Python callback that would outlive this request.
    # No limit here: the newest chats are chosen below, and only from those the user can see.
    matches = set()
    if messages and (expression := fts_query(query)):
        matches = {r[0] for r in db.execute(
            "SELECT DISTINCT chat_id FROM chat_fts WHERE chat_fts MATCH ?", (expression,))}
    # Newer chats keep their words here. The table above has only their titles.
    if messages and (expression := fts_query(folded(query))):
        matches |= {r[0] for r in db.execute(
            "SELECT DISTINCT e.chat_id FROM chat_exchange_fts f JOIN chat_exchanges e ON e.id=f.rowid "
            "WHERE f.chat_exchange_fts MATCH ?", (expression,))}
    rows = db.execute(f"SELECT t.id,t.title FROM chat_threads t WHERE {_VISIBLE}"
                      f"{'' if messages else _ORDINARY} "
                      "ORDER BY t.pinned DESC,t.updated_at DESC,t.id", (WIKI_STUDY_CHAT_ID,))
    found = []
    for row in rows:
        key = search_key(row["title"])
        if row["id"] in matches or all(word in key for word in words):
            found.append(row)
            if len(found) == limit:
                break
    return found


def _mentions(kb: KnowledgeService, q: str, limit: int) -> Mentions:
    kb.require()
    query = q.strip()
    with kb.db.read() as db:
        pages = _titles(db, query, limit)
        fields = ("m.id,m.title,m.kind,json_extract(m.origin,'$.author') AS author,"
                  "(SELECT year FROM material_publications WHERE material_id=m.id) AS year")
        if query:
            materials, _ = label_rows(
                db, search_key(query), "SELECT DISTINCT " + fields + " FROM {} JOIN materials m "
                "ON m.id=l.material_id WHERE {} ORDER BY m.created_at DESC,m.id LIMIT ?",
                (limit,), words=search_key(query).split())
        else:
            materials = db.execute(f"SELECT {fields} FROM materials m ORDER BY created_at DESC,id LIMIT ?",
                                   (limit,)).fetchall()
        chats = _chat_titles(db, query, limit, messages=False)
    return Mentions(
        pages=[KbPageRef.model_validate(dict(row)) for row in pages],
        materials=[KbRef(type="material", id=r["id"], title=r["title"]) for r in materials],
        material_meta={r["id"]: {"kind": r["kind"], "by": r["author"], "year": r["year"]} for r in materials},
        chats=[KbRef(type="chat", id=r["id"], title=r["title"]) for r in chats],
        folders=[folder_view(f) for f in kb.folder_repo.catalog(
            limit, after=None, query=query, user_only=False)],
    )


@router.get("/mentions")
async def mentions(kb: KbDep, q: Annotated[str, Query(max_length=200)] = "",
                   limit: Annotated[int, Query(ge=1, le=50)] = 8) -> Mentions:
    return await kb_call(_mentions, kb, q, limit)


def _search(kb: KnowledgeService, query: str, limit: int) -> dict[str, Any]:
    start = perf_counter()
    library = kb.require().library_id
    hits = search_index(kb.db, query, limit=limit, evidence=True)
    titles, _ = search_materials(kb.db, query, limit=limit)
    method = ""
    if not (hits.degraded or titles or hits.fragments or hits.pages or hits.blocks):
        for candidate, alternative in alternatives(kb.db, query):
            hits = search_index(kb.db, alternative, limit=limit, evidence=True)
            titles, _ = search_materials(kb.db, alternative, limit=limit)
            if hits.degraded or titles or hits.fragments or hits.pages or hits.blocks:
                method = candidate
                break
    matched = {item.id: item.matched_field for item in titles}
    materials = list(dict.fromkeys([r.id for r in titles] + [f.material_id for f in hits.fragments]))[:limit]
    pages = list(dict.fromkeys([p.id for p in hits.pages] + [b.page_id for b in hits.blocks]))[:limit]
    with kb.db.read() as db:
        mats = db.execute("""
            SELECT m.id, m.kind, m.title, m.status, f.name AS folder, r.percent AS percent,
                   json_extract(m.origin,'$.size_bytes') AS bytes, pub.year,
                   json_extract(m.origin,'$.author') AS author, json_extract(m.origin,'$.venue') AS venue,
                   CASE WHEN m.kind='pdf' THEN
                     (SELECT page FROM fragments WHERE material_id=m.id AND page IS NOT NULL
                       ORDER BY seg DESC LIMIT 1) END AS pages,
                   (SELECT json_group_array(title) FROM (
                       SELECT p.title FROM page_sources s JOIN pages p ON s.page_id=p.id
                        WHERE s.material_id=m.id AND p.kind NOT IN ('test','deck') LIMIT 3)) AS refs,
                   (SELECT count(*) FROM page_sources s JOIN pages p ON s.page_id=p.id
                     WHERE s.material_id=m.id AND p.kind NOT IN ('test','deck')) cited
              FROM json_each(?) j JOIN materials m ON m.id=j.value JOIN folders f ON m.folder_id=f.id
              LEFT JOIN paper_reading r ON r.material_id=m.id AND r.library_id=?
              LEFT JOIN material_publications pub ON pub.material_id=m.id ORDER BY j.key
        """, (json.dumps(materials), library)).fetchall()
        wiki = db.execute("""
            SELECT p.id, p.kind, p.title, p.indexed_at AS updated,
                   (SELECT substr(b.text,1,320) FROM blocks b WHERE b.page_id=p.id
                     ORDER BY b.rowid LIMIT 1) summary,
                   (SELECT count(*) FROM page_sources s WHERE s.page_id=p.id) sources,
                   (SELECT json_group_array(title) FROM (
                       SELECT DISTINCT related.title FROM edges e JOIN pages related ON related.id=e.dst_id
                        WHERE e.src_kind='page' AND e.src_id=p.id AND e.dst_kind='page' LIMIT 4)) AS links
              FROM json_each(?) j JOIN pages p ON p.id=j.value ORDER BY j.key
        """, (json.dumps(pages),)).fetchall()
        study_ids = [r["id"] for r in _titles(db, query, limit, study=True)]
        study = db.execute("""
            SELECT p.id,p.title,p.kind,
                   (SELECT count(*) FROM blocks b WHERE b.page_id=p.id AND b.kind='from_source') cards,
                   (SELECT min(due) FROM study_cards c WHERE c.page_id=p.id AND c.suspended=0) AS next,
                   (SELECT count(*) FROM study_cards c WHERE c.page_id=p.id AND c.suspended=0
                       AND datetime(c.due)<=datetime('now')) due
              FROM json_each(?) j JOIN pages p ON p.id=j.value ORDER BY j.key
        """, (json.dumps(study_ids),)).fetchall()
        chat_ids = [r["id"] for r in _chat_titles(db, query, limit, messages=True)]
        chats = db.execute(f"""
            SELECT t.id,t.title,t.updated_at,{_PLACE},
                   (SELECT count(*) FROM chat_messages m WHERE m.chat_id=t.id AND role='assistant') answers,
                   (SELECT substr(json_extract(m.input,'$.text'),1,280) FROM chat_messages m
                    WHERE m.chat_id=t.id AND role='user' AND json_valid(m.input)
                    ORDER BY seq DESC LIMIT 1) last
              FROM json_each(?) j JOIN chat_threads t ON t.id=j.value ORDER BY j.key
        """, (json.dumps(chat_ids),)).fetchall()
    return {"materials": [dict(m, refs=json.loads(m["refs"]), matched_field=matched.get(m["id"], "text"))
                          for m in mats],
            **({"match_method": method, "matched_query": hits.query} if method else {}),
            "wiki": [dict(p, links=json.loads(p["links"])) for p in wiki], "limit": limit,
            "study": list(map(dict, study)), "chats": list(map(dict, chats)),
            "degraded": hits.degraded, "elapsed": round((perf_counter() - start) * 1000, 3)}


@router.get("/search")
async def search(kb: KbDep, q: Annotated[str, Query(min_length=1, max_length=500)],
                 limit: Annotated[int, Query(ge=1, le=50)] = 12) -> dict[str, Any]:
    return await kb_call(_search, kb, q.strip(), limit)
