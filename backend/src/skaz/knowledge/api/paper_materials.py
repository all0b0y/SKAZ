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
from . import paper_removal
from .deps import KbDep, kb_call
from .materials import WikiDep, Year
from .schemas_wiki2 import KbMaterialUpdate

router = APIRouter(prefix="/kb/paper/materials", tags=["paper"], include_in_schema=False)
router.include_router(paper_removal.router)

Limit = Annotated[int, Query(ge=1, le=80)]
Kind = Literal["all", "documents", "pdf", "book", "web", "media", "note",
               "slides", "docx", "image", "recording"]
Issue = Literal["paused", "interrupted", "ingest_failed", "changed", "ocr", "failed"]
Sort = Literal["added", "date", "title", "read", "cited"]
State = Literal["ready", "processing", "attention", "failed"]
Identifier = Annotated[str | None, Query(min_length=1, max_length=128)]


class PaperMaterial(BaseModel):
    id: str
    title: str
    key: str
    kind: str
    status: State
    issue: Issue | None
    ocr_issues: dict[str, str] | None
    job_id: str | None
    position: int | None
    created_at: str
    folder_id: str
    folder_name: str
    by: str | None
    source: str | None
    source_format: str
    display_format: str | None
    year: int | None
    year_end: int | None
    month: int | None
    day: int | None
    guess: bool
    publication_source: str | None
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
    total: int | None
    counts: dict[str, int]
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
    position: int | None = Field(default=None, strict=True, ge=0, le=100)


# The title, status and count used for sorting must be identical across pages.
# The SQL fragments below are fixed expressions. User values are always bound.
_WIKI = """(SELECT count(*) FROM page_sources s JOIN pages p ON p.id=s.page_id
              WHERE s.material_id=m.id AND p.kind NOT IN ('deck','test'))"""
_READ = "coalesce(r.percent, CASE WHEN a.opened_at IS NOT NULL THEN 0 END)"
_BUCKET = """CASE
    WHEN m.status='failed' THEN 'failed'
    WHEN m.status IN ('recording','processing') OR j.state IN ('queued','running') THEN 'processing'
    WHEN j.state IN ('paused','interrupted') THEN j.state
    WHEN j.state='failed' THEN 'ingest_failed'
    WHEN json_type(m.origin,'$.ocr_issues')='object'
         AND EXISTS(SELECT 1 FROM json_each(m.origin,'$.ocr_issues') WHERE type='text' AND value!='blank')
      THEN 'ocr'
    WHEN EXISTS(SELECT 1 FROM freshness_marks fm WHERE fm.material_id=m.id AND NOT fm.kept_marked)
      THEN 'changed'
    ELSE 'ready' END"""
_ATTENTION = ("paused", "interrupted", "ingest_failed", "changed", "ocr")
_JOINS = """
 FROM materials m
 LEFT JOIN jobs j ON j.rowid=(
    SELECT recent.rowid FROM jobs recent
    WHERE recent.target_id=m.id AND recent.kind IN ('ingest','refresh')
    ORDER BY recent.created_at DESC,recent.rowid DESC LIMIT 1)
 LEFT JOIN paper_reading r ON r.material_id=m.id AND r.library_id=:library
 LEFT JOIN material_activity a ON a.material_id=m.id AND a.library_id=:library
"""
_MONTH = "coalesce(pub.month,cast(substr(pub.publication_date,6,2) AS INTEGER))"
_DAY = "cast(substr(pub.publication_date,9,2) AS INTEGER)"
# Unicode casefold and Ё = Е, with an ID tie-breaker even between pages.
_SORTS = {"title": "skaz_fold(m.title)", "read": f"coalesce({_READ},-1)",
          "date": f"coalesce(pub.year*10000+coalesce({_MONTH},0)*100+coalesce({_DAY},0),0)",
          "cited": _WIKI, "added": "m.created_at"}
_SLIDES = """(lower(json_extract(m.origin,'$.file_name')) LIKE '%.pptx'
             OR lower(json_extract(m.origin,'$.file_name')) LIKE '%.key')"""
_RECORDINGS = "m.kind IN ('recording','audio','video','video_link')"
_KINDS = {
    "documents": f"m.kind IN ('pdf','book','docx') AND NOT coalesce({_SLIDES},0)",
    "pdf": f"m.kind='pdf' AND NOT coalesce({_SLIDES},0)",
    "book": f"m.kind='book' AND NOT coalesce({_SLIDES},0)",
    "web": "m.kind='web'",
    "media": f"{_RECORDINGS} OR {_SLIDES}",
    "note": "m.kind='text'",
    "recording": _RECORDINGS,
    "slides": _SLIDES,
    "docx": "m.kind='docx'",
    "image": "m.kind='image'",
}


def _row(row: sqlite3.Row) -> PaperMaterial:
    origin = json.loads(row["origin"] or "{}") or {}
    source = origin.get("file_name")
    source_format = "slides" if row["slides"] else row["kind"]
    if source_format == "book" and str(source or "").lower().endswith(".pdf"):
        source_format = "pdf"
    issues = origin.get("ocr_issues")
    if not isinstance(issues, dict):
        issues = {}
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
    bucket = row["bucket"]
    if bucket == "processing" and row["counters"]:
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
        status="attention" if bucket in _ATTENTION else bucket,
        issue=None if bucket in ("processing", "ready") else bucket,
        ocr_issues={p: reason for p, reason in issues.items()
                    if isinstance(reason, str) and reason != "blank"} or None,
        job_id=row["job_id"], position=row["position"],
        source_format=source_format, display_format=origin.get("display_format"),
        year_end=row["year_end"], month=row["month"], day=row["day"], guess=bool(row["guess"]),
        publication_source=row["publication_source"], created_at=row["created_at"],
        folder_id=row["folder_id"],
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
            OR instr(pub.year,:query)>0 OR instr(pub.year_end,:query)>0""")

    def where(terms: list[str]) -> str:
        return " WHERE " + " AND ".join(f"({term})" for term in terms) if terms else ""

    scope = _JOINS + """
        JOIN material_access x ON x.id=m.id
        JOIN folders f ON m.folder_id=f.id
        LEFT JOIN material_publications pub ON pub.material_id=m.id"""
    state = []
    if status:
        state.append(f"{_BUCKET} IN {_ATTENTION}" if status == "attention" else f"{_BUCKET}=:status")
    unknown_sql = None
    if years:
        # Before the date window and cursor, but after all other filters.
        unknown_sql = f"SELECT count(*) {scope}" + where([*clauses, *state, "pub.year IS NULL"])
        values["start"], values["end"] = years
        window = "coalesce(pub.year_end,pub.year)>=:start AND pub.year<=:end"
        clauses.append(f"({window}) OR pub.year IS NULL" if include_unknown else window)
    count_sql = f"SELECT {_BUCKET},count(*) {scope}{where(clauses)} GROUP BY 1"
    clauses.extend(state)
    if after_id:
        clauses.append(f"({column},m.id) {comparison} (:key,:after)")
    sql = f"""
        SELECT m.id,m.title,m.origin,m.kind,m.created_at,m.folder_id,f.name AS folder_name,
            {_SLIDES} AS slides,
            {_BUCKET} AS bucket, {_WIKI} AS wiki, {_READ} AS read, {column} AS sort_key,
            x.n,pub.year,pub.year_end,pub.guess,pub.origin AS publication_source,
            {_MONTH} AS month,{_DAY} AS day,
            coalesce(pos.percent,r.percent) AS position,j.id AS job_id,j.step,d.counters,
            (SELECT page FROM fragments WHERE material_id=m.id AND page IS NOT NULL
             ORDER BY page DESC LIMIT 1) AS pages,
            (SELECT coalesce(end_ms,start_ms) FROM fragments
             WHERE material_id=m.id AND start_ms IS NOT NULL
             ORDER BY start_ms DESC LIMIT 1) AS duration
        {scope}
        LEFT JOIN ingest_jobs d ON d.job_id=j.id
        LEFT JOIN paper_position pos ON pos.material_id=m.id AND pos.library_id=:library
        {where(clauses)} ORDER BY {column} {direction},m.id {direction} LIMIT :limit
    """
    total = unknown_count = None
    counts: dict[str, int] = {}
    with kb.db.read() as conn:
        values["library"] = kb.require().library_id
        rows = conn.execute(sql, values).fetchall()
        if not after_id:
            counts = dict(conn.execute(count_sql, values))
            if unknown_sql:
                unknown_count = conn.execute(unknown_sql, values).fetchone()[0]
            if status == "attention":
                total = sum(counts.get(issue, 0) for issue in _ATTENTION)
            else:
                total = counts.get(status, 0) if status else sum(counts.values())
    return PaperCatalog(items=[_row(row) for row in rows[:limit]], more=len(rows) > limit,
                        unknown_count=unknown_count, total=total, counts=counts)


@router.get("")
async def paper_materials(
    kb: KbDep,
    limit: Limit = 40,
    kind: Kind = "all",
    sort: Sort = "added",
    status: Literal["processing", "attention"] | Issue | None = None,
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
    if after_key is not None and sort in ("read", "cited", "date"):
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
            f"""SELECT {_BUCKET} AS state,count(*) AS n,sum({_WIKI}) AS cited,
                       count(*) FILTER(WHERE r.percent=100) AS finished
                {_JOINS} GROUP BY 1""", {"library": kb.require().library_id},
        ).fetchall()
    counts = {row["state"]: row["n"] for row in rows}
    return PaperStats(
        total=sum(counts.values()), ready=counts.get("ready", 0),
        attention=sum(counts.get(issue, 0) for issue in _ATTENTION),
        processing=counts.get("processing", 0), failed=counts.get("failed", 0),
        finished=sum(row["finished"] for row in rows), cited=sum(row["cited"] for row in rows),
        updated=None,  # Creation time does not measure the last update.
    )


@router.get("/stats")
async def material_stats(kb: KbDep) -> PaperStats:
    return await kb_call(_stats, kb)


def _refs(kb: KnowledgeService, mid: str, limit: int, after: str | None) -> PaperRefs:
    with kb.db.read() as conn:
        kb.require()
        if not conn.execute("SELECT 1 FROM materials WHERE id=?", (mid,)).fetchone():
            raise NotFound("Material not found.")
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


def _progress(kb: KnowledgeService, mid: str, body: PaperReading) -> dict[str, int]:
    position = body.percent if body.position is None else body.position
    with kb.writing(), kb.db.write() as conn:
        library = kb.require().library_id
        if not conn.execute("SELECT 1 FROM materials WHERE id=?", (mid,)).fetchone():
            raise NotFound("Material not found.")
        conn.execute(
            """INSERT INTO paper_reading(library_id,material_id,percent) VALUES (?,?,?)
               ON CONFLICT(library_id,material_id) DO UPDATE SET percent=excluded.percent
               WHERE excluded.percent>paper_reading.percent""",
            (library, mid, max(body.percent, position)),
        )
        conn.execute(
            """INSERT INTO paper_position(library_id,material_id,percent) VALUES (?,?,?)
               ON CONFLICT(library_id,material_id) DO UPDATE SET percent=excluded.percent""",
            (library, mid, position),
        )
        percent = conn.execute("SELECT percent FROM paper_reading WHERE library_id=? AND material_id=?",
                               (library, mid)).fetchone()[0]
        return {"percent": percent, "position": position}


@router.put("/{material_id}/progress")
async def save_progress(material_id: str, body: PaperReading, kb: KbDep) -> dict[str, int]:
    return await kb_call(_progress, kb, material_id, body)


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


class PaperMove(KbMaterialUpdate):
    expected_title: str | None = Field(default=None, max_length=255)
    expected_folder_id: str | None = Field(default=None, max_length=128)


@router.patch("/{material_id}")
async def move(material_id: str, body: PaperMove, wiki: WikiDep) -> dict[str, str | list[str]]:
    """Reuse the library transaction, without sending the entire source back to the window."""
    if not body.folder_id and not body.title:
        raise HTTPException(422, "Choose a title or a folder.")
    warnings = await kb_call(wiki.move_with_warnings, material_id, title=body.title, folder_id=body.folder_id,
                             expected_title=body.expected_title, expected_folder_id=body.expected_folder_id)
    return {"id": material_id, "warnings": warnings} if warnings else {"id": material_id}
