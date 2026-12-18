"""Small, cursor-paged projections for the Paper list, shelf and inspector.

Use index rows throughout. No fragment text, storage paths, file reads or per-row
requests. Count distinct wiki pages using the source, excluding study items.
"""

from __future__ import annotations

import json
import sqlite3
from typing import Annotated, Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field

from ..errors import NotFound
from ..index.keys import search_key
from ..service import KnowledgeService
from ..sources.duplicates import find_duplicate
from .deps import KbDep, kb_call
from .materials import WikiDep, Year
from .schemas_wiki2 import KbMaterialUpdate

router = APIRouter(prefix="/kb/paper/materials", tags=["paper"], include_in_schema=False)

Limit = Annotated[int, Query(ge=1, le=80)]
Kind = Literal["all", "documents", "pdf", "book", "web", "media", "note"]
Sort = Literal["added", "title", "read", "cited"]
State = Literal["ready", "processing", "attention", "failed"]
Identifier = Annotated[str | None, Query(min_length=1, max_length=128)]


class PaperMaterial(BaseModel):
    id: str
    title: str
    key: str
    kind: str
    status: State
    created_at: str
    folder_id: str
    folder_name: str
    by: str | None
    source: str | None
    year: int | None
    size: int | None
    count: int
    duration: int | None
    pages: int | None
    read: int | None
    wiki: int
    step: str | None
    progress: int | None


class PaperCatalog(BaseModel):
    items: list[PaperMaterial]
    more: bool
    unknown_count: int | None = None


class PaperStats(BaseModel):
    total: int
    ready: int
    attention: int
    failed: int
    processing: int
    finished: int
    cited: int
    updated: str | None


class PaperRef(BaseModel):
    id: str
    kind: str
    title: str


class PaperRefs(BaseModel):
    items: list[PaperRef]
    more: bool


class PaperReading(BaseModel):
    model_config = ConfigDict(extra="forbid")
    percent: int = Field(strict=True, ge=0, le=100)


# The title, status and count used for sorting must be identical across pages.
# The SQL fragments below are fixed expressions. User values are always bound.
_WIKI = """(SELECT count(*) FROM page_sources s JOIN pages p ON p.id=s.page_id
              WHERE s.material_id=m.id AND p.kind NOT IN ('deck','test'))"""
_READ = "coalesce(r.percent, CASE WHEN a.opened_at IS NOT NULL THEN 0 END)"
_STATE = """CASE
    WHEN m.status='failed' THEN 'failed'
    WHEN m.status IN ('recording','processing') OR j.state IN ('queued','running') THEN 'processing'
    WHEN j.state IN ('failed','paused','interrupted')
      OR EXISTS(SELECT 1 FROM freshness_marks fm WHERE fm.material_id=m.id AND NOT fm.kept_marked)
      THEN 'attention'
    ELSE 'ready' END"""
_JOINS = """
 FROM materials m
 LEFT JOIN jobs j ON j.rowid=(
    SELECT recent.rowid FROM jobs recent
    WHERE recent.target_id=m.id AND recent.kind IN ('ingest','refresh')
    ORDER BY recent.created_at DESC,recent.rowid DESC LIMIT 1)
 LEFT JOIN paper_reading r ON r.material_id=m.id AND r.library_id=:library
 LEFT JOIN material_activity a ON a.material_id=m.id AND a.library_id=:library
"""
_SORTS = {"title": "m.title COLLATE NOCASE", "read": f"coalesce({_READ},-1)",
          "cited": _WIKI, "added": "m.created_at"}
_SLIDES = """(lower(json_extract(m.origin,'$.file_name')) LIKE '%.pptx'
             OR lower(json_extract(m.origin,'$.file_name')) LIKE '%.key')"""
_KINDS = {
    "documents": f"m.kind='book' OR (m.kind='pdf' AND NOT coalesce({_SLIDES},0))",
    "pdf": f"m.kind='pdf' AND NOT coalesce({_SLIDES},0)",
    "book": "m.kind='book'",
    "web": "m.kind='web'",
    "media": f"m.kind IN ('recording','audio','video','video_link') OR {_SLIDES}",
    "note": "m.kind IN ('text','image','docx')",
}


def _row(row: sqlite3.Row) -> PaperMaterial:
    origin = json.loads(row["origin"] or "{}") or {}
    source = origin.get("file_name")
    if origin.get("url"):
        try:
            source = urlsplit(str(origin["url"])).hostname
        except ValueError:
            source = None
    by = origin.get("author") or origin.get("authors")
    if isinstance(by, list):
        by = ", ".join(item for item in by if isinstance(item, str)) or None
    if not isinstance(by, str):
        by = "You" if origin.get("type") in ("paste", "recording") else None
    progress = None
    if row["status"] == "processing" and row["counters"]:
        counters = json.loads(row["counters"])
        done, total = counters.get("parts_done"), counters.get("parts_total")
        if isinstance(done, int) and isinstance(total, int) and total > 0:
            progress = max(0, min(100, round(100 * done / total)))
    size = origin.get("size_bytes")
    # A document can end with scans or blank pages. The last text fragment
    # only identifies the last page with text, not the length of the PDF.
    pages = origin.get("page_count") if origin.get("display_format") == "document" else row["pages"]
    return PaperMaterial(
        id=row["id"], title=row["title"], key=str(row["sort_key"]), kind=row["kind"],
        status=row["status"], created_at=row["created_at"], folder_id=row["folder_id"],
        folder_name=row["folder_name"], by=by, source=source, year=row["year"],
        size=size if isinstance(size, int) and size >= 0 else None, count=row["n"],
        duration=row["duration"], pages=pages if type(pages) is int and pages > 0 else None,
        read=row["read"], wiki=row["wiki"],
        step=row["step"], progress=progress,
    )


def _catalog(kb: KnowledgeService, limit: int, kind: Kind, sort: Sort, status: str | None,
             folder_id: str | None, query: str, mid: str | None, after_id: str | None,
             key: str | int | None, selected: list[str] | None = None,
             years: tuple[int, int] | None = None, include_unknown: bool = True) -> PaperCatalog:
    column = _SORTS[sort]
    direction, comparison = ("ASC", ">") if sort == "title" else ("DESC", "<")
    values: dict[str, str | int | None] = {
        "folder": folder_id, "status": status, "query": search_key(query), "id": mid,
        "key": key, "after": after_id, "limit": limit + 1,
    }
    clauses = []
    if folder_id:
        clauses.append("m.folder_id=:folder")
    if status:
        clauses.append(f"{_STATE}=:status")
    if mid:
        clauses.append("m.id=:id")
    if selected:
        clauses.append("m.id IN (SELECT value FROM json_each(:selected))")
        values["selected"] = json.dumps(selected)
    if kind != "all":
        clauses.append(_KINDS[kind])
    if query:
        clauses.append("""EXISTS(
            SELECT 1 FROM search_labels l WHERE l.material_id=m.id AND instr(l.folded,:query)>0)
            OR instr(skaz_fold(json_extract(m.origin,'$.file_name')),:query)>0
            OR instr(skaz_fold(json_extract(m.origin,'$.author')),:query)>0
            OR instr(skaz_fold(json_extract(m.origin,'$.authors')),:query)>0
            OR instr(skaz_fold(json_extract(m.origin,'$.url')),:query)>0
            OR instr(pub.year,:query)>0""")
    # The public publication-counts endpoint covers whole folders. Paper's
    # narrower filters need the same predicates as the list, before its cursor.
    count_sql = None
    if years:
        if not after_id and (query or status or mid or selected or kind != "all"):
            scope = " AND ".join(f"({clause})" for clause in [*clauses, "pub.year IS NULL"])
            joins = _JOINS if status else "FROM materials m"
            count_sql = (f"SELECT count(*) {joins} LEFT JOIN material_publications pub "
                         f"ON pub.material_id=m.id WHERE {scope}")
        values["start"], values["end"] = years
        window = "pub.year>=:start AND coalesce(pub.year_end,pub.year)<=:end"
        clauses.append(f"({window}) OR pub.year IS NULL" if include_unknown else window)
    if after_id:
        clauses.append(f"({column},m.id) {comparison} (:key,:after)")
    where = " WHERE " + " AND ".join(f"({clause})" for clause in clauses) if clauses else ""
    sql = f"""
        SELECT m.id,m.title,m.origin,m.kind,m.created_at,m.folder_id,f.name AS folder_name,
            {_STATE} AS status, {_WIKI} AS wiki, {_READ} AS read, {column} AS sort_key,
            x.n,pub.year,j.step,d.counters,
            (SELECT page FROM fragments WHERE material_id=m.id AND page IS NOT NULL
             ORDER BY page DESC LIMIT 1) AS pages,
            (SELECT coalesce(end_ms,start_ms) FROM fragments
             WHERE material_id=m.id AND start_ms IS NOT NULL
             ORDER BY start_ms DESC LIMIT 1) AS duration
        {_JOINS}
        JOIN folders f ON m.folder_id=f.id
        JOIN material_access x ON x.id=m.id
        LEFT JOIN ingest_jobs d ON d.job_id=j.id
        LEFT JOIN material_publications pub ON pub.material_id=m.id
        {where} ORDER BY {column} {direction},m.id {direction} LIMIT :limit
    """
    with kb.db.read() as conn:
        values["library"] = kb.require().library_id
        rows = conn.execute(sql, values).fetchall()
        unknown_count = conn.execute(count_sql, values).fetchone()[0] if count_sql else None
    return PaperCatalog(items=[_row(row) for row in rows[:limit]], more=len(rows) > limit,
                        unknown_count=unknown_count)


@router.get("")
async def paper_materials(
    kb: KbDep,
    limit: Limit = 40,
    kind: Kind = "all",
    sort: Sort = "added",
    status: Literal["processing", "attention", "failed"] | None = None,
    folder_id: Identifier = None,
    q: Annotated[str, Query(max_length=255)] = "",
    id: Identifier = None,
    selected: Annotated[str | None, Query(min_length=1, max_length=8192)] = None,
    after_id: Identifier = None,
    after_key: Annotated[str | None, Query(max_length=1024)] = None,
    year_from: Year | None = None,
    year_to: Year | None = None,
    include_unknown: bool = True,
) -> PaperCatalog:
    years = None
    if year_from is not None or year_to is not None:
        if year_from is None or year_to is None or year_from > year_to:
            raise HTTPException(422, "Choose an ordered year range.")
        years = (year_from, year_to)
    if (after_key is None) != (after_id is None):
        raise HTTPException(422, "A material cursor needs both sort key and id.")
    key: str | int | None = after_key
    if after_key is not None and sort in ("read", "cited"):
        if not after_key.removeprefix("-").isdecimal() or len(after_key) > 16:
            raise HTTPException(422, "Invalid numeric cursor.")
        key = int(after_key)
    picks = selected.split(",") if selected else None
    if picks and (len(picks) > 80 or any(not item or len(item) > 128 for item in picks)):
        raise HTTPException(422, "Choose up to 80 materials.")
    return await kb_call(
        _catalog, kb, limit, kind, sort, status, folder_id, q.strip(), id, after_id, key, picks,
        years, include_unknown
    )


def _stats(kb: KnowledgeService) -> PaperStats:
    with kb.db.read() as conn:
        rows = conn.execute(
            f"""SELECT {_STATE} AS state,count(*) AS n,sum({_WIKI}) AS cited,
                       count(*) FILTER(WHERE r.percent>=95) AS finished,max(m.created_at) AS latest
                {_JOINS} GROUP BY 1""", {"library": kb.require().library_id},
        ).fetchall()
    counts = {row["state"]: row["n"] for row in rows}
    return PaperStats(
        total=sum(counts.values()), ready=counts.get("ready", 0), attention=counts.get("attention", 0),
        processing=counts.get("processing", 0), failed=counts.get("failed", 0),
        finished=sum(row["finished"] for row in rows), cited=sum(row["cited"] for row in rows),
        updated=max((row["latest"] for row in rows), default=None),
    )


@router.get("/stats")
async def material_stats(kb: KbDep) -> PaperStats:
    return await kb_call(_stats, kb)


def _refs(kb: KnowledgeService, mid: str, limit: int, after: str | None) -> PaperRefs:
    with kb.db.read() as conn:
        kb.require()
        rows = conn.execute(
            """SELECT p.id,p.title,p.kind FROM page_sources s JOIN pages p ON p.id=s.page_id
               WHERE s.material_id=? AND s.page_id>? ORDER BY s.page_id LIMIT ?""",
            (mid, after or "", limit + 1),
        ).fetchall()
    return PaperRefs(items=[PaperRef(**dict(row)) for row in rows[:limit]], more=len(rows) > limit)


@router.get("/{material_id}/refs")
async def material_refs(material_id: str, kb: KbDep, limit: Limit = 32,
                        after_id: Identifier = None) -> PaperRefs:
    return await kb_call(_refs, kb, material_id, limit, after_id)


def _progress(kb: KnowledgeService, mid: str, percent: int) -> None:
    with kb.writing(), kb.db.write() as conn:
        library = kb.require().library_id
        if not conn.execute("SELECT 1 FROM materials WHERE id=?", (mid,)).fetchone():
            raise NotFound("Material not found.")
        conn.execute(
            """INSERT INTO paper_reading(library_id,material_id,percent) VALUES (?,?,?)
               ON CONFLICT(library_id,material_id) DO UPDATE SET percent=excluded.percent
               WHERE excluded.percent>paper_reading.percent""",
            (library, mid, percent),
        )


@router.put("/{material_id}/progress")
async def save_progress(material_id: str, body: PaperReading, kb: KbDep) -> dict[str, int]:
    await kb_call(_progress, kb, material_id, body.percent)
    return {"percent": body.percent}


class PaperDuplicate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    url: str | None = Field(default=None, min_length=1, max_length=4096)
    sha256: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")


def _duplicate(kb: KnowledgeService, body: PaperDuplicate) -> str | None:
    kb.require()
    match = find_duplicate(kb, urls=[body.url], digest=body.sha256)
    return match.material_id if match else None


@router.post("/duplicate")
async def duplicate(body: PaperDuplicate, kb: KbDep) -> dict[str, str | None]:
    """Local identity index only. Never fetch the URL or read arbitrary paths."""
    if (body.url is None) == (body.sha256 is None):
        raise HTTPException(422, "Choose one address or content fingerprint.")
    return {"id": await kb_call(_duplicate, kb, body)}


@router.patch("/{material_id}")
async def move(material_id: str, body: KbMaterialUpdate, wiki: WikiDep) -> dict[str, str]:
    """Reuse the library transaction, without sending the entire source back to the window."""
    if not body.folder_id and not body.title:
        raise HTTPException(422, "Choose a title or a folder.")
    await kb_call(wiki.move_material, material_id, title=body.title, folder_id=body.folder_id)
    return {"id": material_id}
