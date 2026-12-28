"""Validate explicit addresses and bind a preview to that library snapshot."""
from __future__ import annotations

import hashlib
import json
import sqlite3
from dataclasses import replace
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from ...visual_transport041.runtime import VisualRequestPlan
from ..chats.context import ATTACHMENT_CHARS, CONTEXT_CHARS, ITEM_CHARS, ContextBuilder
from ..chats.explicit import Document, Window, allocate
from ..chats.model import MessageInput
from ..chats.resolve import MaterialReader
from ..errors import KnowledgeError
from ..ingest.sources import read_exclusions
from ..library.library import material_stamp
from ..markdown.source import Fragment
from ..markdown.text import quote_in_fragment
from ..service import KnowledgeService
from ..sources.reader import reader_version
from ..sources.service import SourceService
from ..study.store import study_version
from .bb_bindings import BbBindingConflict
from .bb_models import BbSavedInput, BbSourceInput, Revision


def explicit_ids(given: BbSourceInput | BbSavedInput) -> set[str]:
    ids = set(given.attachments)
    ids.update(ref.id for ref in given.mentions if ref.type != "chat")
    ids.update(q.id for q in given.quotes if q.source != "chat")
    return ids


def study_stamp(conn: sqlite3.Connection, given: BbSourceInput) -> str:
    picked = given.selection
    selected = picked.block_id if picked and picked.kind == "study" else None
    return study_version(conn, given.context.open_study_id, selected)


def source_stamps(conn: sqlite3.Connection, kb: KnowledgeService, ids: set[str]) -> dict[str, str]:
    """Use the index token, plus live file and exclusion state outside SQLite."""
    if not ids:
        return {}
    result = {}
    keys = json.dumps(sorted(ids))
    for key, version, directory, source in conn.execute(
        "SELECT m.id,v.version,m.rel_dir,m.source_file FROM materials m "
        "LEFT JOIN chat_materials_versions v ON v.id=m.id WHERE m.id IN (SELECT value FROM json_each(?))",
        (keys,),
    ):
        state = hashlib.sha256()
        if version:
            state.update(version.encode())
        else:
            for query in ("SELECT m.*,f.name FROM materials m JOIN folders f ON f.id=m.folder_id "
                          "WHERE m.id=?", "SELECT * FROM material_access WHERE id=?",
                          "SELECT * FROM corrections WHERE material_id=? ORDER BY id",
                          "SELECT * FROM material_publications WHERE material_id=?",
                          "SELECT * FROM freshness_link_observations WHERE material_id=? ORDER BY rowid",
                          "SELECT * FROM fragments WHERE material_id=? ORDER BY ordinal"):
                for part in conn.execute(query, (key,)):
                    state.update(json.dumps(tuple(part)).encode())
        try:
            root = kb.library_root
            state.update(material_stamp(root / directory, root / source).encode())
            state.update(json.dumps(sorted(read_exclusions(root / directory))).encode())
        except (OSError, ValueError):
            state.update(b"unreadable")
        result[key] = state.hexdigest()
    for key, version in conn.execute(
        "SELECT p.id,v.version FROM pages p LEFT JOIN chat_pages_versions v ON v.id=p.id "
        "WHERE p.id IN (SELECT value FROM json_each(?))", (keys,),
    ):
        if not version:
            state = hashlib.sha256()
            for query in ("SELECT * FROM pages WHERE id=?",
                          "SELECT * FROM page_folders WHERE page_id=? ORDER BY folder_id",
                          "SELECT * FROM page_sources WHERE page_id=? ORDER BY material_id",
                          "SELECT * FROM citations WHERE page_id=? ORDER BY block_id, ordinal",
                          "SELECT * FROM blocks WHERE page_id=? ORDER BY ordinal"):
                for part in conn.execute(query, (key,)):
                    state.update(json.dumps(tuple(part)).encode())
            version = state.hexdigest()
        result[key] = version
    return result


def source_revision(conn: sqlite3.Connection, given: BbSourceInput | BbSavedInput, *,
                    kb: KnowledgeService, stamps: dict[str, str] | None = None,
                    legacy: bool = False) -> str | None:
    if legacy:
        return _legacy_revision(conn, given, stamps=stamps)
    ids = explicit_ids(given)
    if not ids:
        return None
    current = source_stamps(conn, kb, ids)
    if stamps is not None:
        stamps.update(current)
    data = json.dumps((sorted(ids), given.reader_anchor, current), sort_keys=True)
    return hashlib.sha256(data.encode()).hexdigest()


def _legacy_revision(conn: sqlite3.Connection, given: BbSourceInput | BbSavedInput, *,
                    stamps: dict[str, str] | None = None) -> str | None:
    """Caller already authorized every item. Do not expose any fingerprint of denied items."""
    ids = set(given.attachments)
    ids.update(ref.id for ref in given.mentions if ref.type != "chat")
    ids.update(q.id for q in given.quotes if q.source != "chat")
    if not ids:
        return None
    digest = hashlib.sha256()
    per_source = {}
    selected = json.dumps(sorted(ids))
    digest.update(selected.encode())
    digest.update((given.reader_anchor or "").encode())
    # Stream rows in stable order. A replacement keeping the same name or segment count
    # must invalidate the packet as well, even in migrated libraries without a stamp.
    for query in (
        "SELECT m.id,m.folder_id,m.title,m.kind,m.status,m.origin,a.stamp,a.source_revision "
        "FROM materials m LEFT JOIN material_access a ON m.id=a.id "
        "WHERE m.id IN (SELECT value FROM json_each(?)) ORDER BY m.id",
        "SELECT material_id,seg,page,start_ms,end_ms,speaker,text FROM fragments "
        "WHERE material_id IN (SELECT value FROM json_each(?)) ORDER BY material_id,ordinal",
        "SELECT id,title,file_sha256 FROM pages WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id",
        "SELECT page_id,block_id,hash FROM blocks "
        "WHERE page_id IN (SELECT value FROM json_each(?)) ORDER BY page_id,ordinal",
    ):
        for row in conn.execute(query, (selected,)):
            raw = json.dumps(tuple(row), ensure_ascii=False).encode()
            digest.update(raw)
            if stamps is not None:
                if row[0] not in per_source:
                    per_source[row[0]] = hashlib.sha256()
                per_source[row[0]].update(raw)
    if stamps is not None:
        stamps.update((key, value.hexdigest()) for key, value in per_source.items())
    return digest.hexdigest()


class _Address(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


class _Range(_Address):
    fragment_id: str = Field(pattern=r"^seg-\d+$", max_length=30)
    start: int = Field(ge=0)
    end: int = Field(gt=0)
    page: int | None = Field(default=None, gt=0)


class _Area(_Address):
    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)
    w: float = Field(gt=0, le=1)
    h: float = Field(gt=0, le=1)


class _Orientation(_Address):
    rotate: Literal[0, 90, 180, 270]
    flipX: bool
    flipY: bool


class ReaderAnchor(_Address):
    material_id: str = Field(min_length=1, max_length=200)
    version: Revision
    kind: Literal["text", "figure", "slide", "area", "moment"]
    page: int | None = Field(default=None, gt=0)
    slide: int | None = Field(default=None, gt=0)
    figure_id: str | None = Field(default=None, min_length=1, max_length=200)
    region: int | None = Field(default=None, ge=0)
    rect: _Area | None = None
    orientation: _Orientation | None = None
    start_ms: int | None = Field(default=None, ge=0)
    end_ms: int | None = Field(default=None, ge=0)
    ranges: list[_Range] = Field(default_factory=list, max_length=200)

    def region_text(self, sources: SourceService) -> str:
        from ..sources.figures import read_chart_region, read_figure
        from ..sources.regions import text_regions

        area = self.rect
        page = self.page or self.slide
        if self.figure_id:
            figure = read_figure(sources, self.material_id, self.figure_id)
            if page != figure.page:
                return ""
            target = figure.rect
            is_chart = self.region is None
            content = ""
            if self.region is not None:
                if self.region >= len(figure.regions):
                    return ""
                selected = figure.regions[self.region]
                target = selected.rect
                if selected.kind == "chart":
                    is_chart = True
                    figure = read_chart_region(sources, self.material_id, self.figure_id, self.region)
                elif selected.cells:
                    content = json.dumps(
                        [[c.row, c.column, c.text] for c in selected.cells], ensure_ascii=False,
                    )
            if area and any(abs(a - b) > .00001 for a, b in (
                (target.x, area.x), (target.y, area.y), (target.w, area.w), (target.h, area.h),
            )):
                return ""
            if content:
                return content
            if is_chart and figure.data and figure.data.check.passed:
                points = [[s.name, p.x, p.y] for s in figure.data.series for p in s.points]
                if points:
                    return json.dumps(points, ensure_ascii=False)
            area = _Area(x=target.x, y=target.y, w=target.w, h=target.h)
        record = sources.kb.material_repo.get(self.material_id)
        if not area or not record or (not page and record.kind != "image"):
            return ""
        words = text_regions(sources, self.material_id, page, words=True).regions
        return " ".join(
            word.text for word in words if (word.confidence is None or word.confidence >= .65)
            and area.x <= word.rect.x + word.rect.w / 2 <= area.x + area.w
            and area.y <= word.rect.y + word.rect.h / 2 <= area.y + area.h
            and word.page == page
        ).strip()

    def excerpt(self, reader: MaterialReader, fragments: list[Fragment]) -> tuple[list[Fragment], str | None]:
        record = reader.kb.material_repo.get(self.material_id)
        if (not record or self.version != reader_version(
                record, reader.kb.material_repo.fragments(self.material_id))):
            return [], "BB_READER_CHANGED"
        if self.rect and (self.rect.x + self.rect.w > 1.000001 or self.rect.y + self.rect.h > 1.000001):
            return [], "BB_READER_CHANGED"
        if self.kind == "moment":
            if self.start_ms is None or self.end_ms is None or self.end_ms <= self.start_ms:
                return [], "BB_READER_CHANGED"
            parts = [f for f in fragments if f.start_ms is not None and f.start_ms < self.end_ms
                     and (f.end_ms or f.start_ms + 1) > self.start_ms]
            return parts, None if parts else "BB_MOMENT_NO_TEXT"
        if self.ranges:
            by_id = {f.block_id: f for f in fragments}
            end: dict[str, int] = {}
            parts = []
            for item in sorted(self.ranges, key=lambda r: (int(r.fragment_id[4:]), r.start)):
                f = by_id.get(item.fragment_id)
                if (not f or f.page != item.page or not item.start < item.end <= len(f.text)):
                    return [], "BB_READER_CHANGED"
                start = max(end.get(f.block_id, 0), item.start)
                if item.end > start:
                    parts.append(replace(f, text=f.text[start:item.end]))
                    end[f.block_id] = item.end
            return parts, None
        if self.kind == "slide" and (self.page or self.slide):
            parts = [f for f in fragments if f.page == (self.page or self.slide)]
            return parts, None if parts else "BB_PAGE_NO_TEXT"
        # Never supply the text of a surrounding page for a rectangle without a text layer.
        return [], "BB_REGION_NO_TEXT" if self.kind in ("area", "figure") else "BB_READER_CHANGED"


def parse_anchor(raw: str | None, selected: set[str]) -> ReaderAnchor | None:
    if raw is None:
        return None
    try:
        value = ReaderAnchor.model_validate_json(raw)
    except ValidationError as exc:
        raise BbBindingConflict("BB_READER_CHANGED") from exc
    if value.material_id not in selected:
        raise BbBindingConflict("BB_MENTION_UNAVAILABLE")
    return value


def prepare_windows(builder: ContextBuilder, given: MessageInput, visual: VisualRequestPlan,
                    raw_anchor: str | None, byte_limit: int, sources: SourceService, *,
                    selection_limit: int | None = None) -> dict[str, Window]:
    selected = {ref.id for ref in given.mentions if ref.type == "material"}
    attached = set(given.attachments)
    keys = selected | attached
    candidates = {s.material_id: s for s in visual.candidates if s.permitted}
    if given.context.material_id in candidates and candidates[given.context.material_id].explicit_pages:
        keys.add(given.context.material_id)
    anchor = parse_anchor(raw_anchor, keys)
    prepared: dict[str, Document] = {}
    windows: dict[str, Window] = {}
    for key in sorted(keys):
        source = builder.reader.source(key)
        record = builder.kb.material_repo.get(key)
        if not source or not record:
            windows[key] = Window("unavailable", error="BB_SOURCE_UNAVAILABLE")
            continue
        candidate = candidates.get(key)
        parts = [f for f in source.fragments if f.text.strip()]
        pages: tuple[int, ...] = ()
        exact = anchor is not None and anchor.material_id == key
        header = builder.material_header(record)
        if key == given.context.material_id and key in selected:
            header.append("The user has this mentioned material open next to the chat.")
        region = ""
        if anchor and exact:
            parts, error = anchor.excerpt(builder.reader, parts)
            if error == "BB_REGION_NO_TEXT" and not any(
                f.seg in source.excluded and f.page in (None, anchor.page or anchor.slide)
                for f in source.files.fragments
            ):
                try:
                    region = anchor.region_text(sources)
                except (KnowledgeError, ValueError, OSError, IndexError, KeyError):
                    error = "BB_REGION_UNAVAILABLE"
                if region:
                    error = None
            if error:
                windows[key] = Window("unavailable", error=error)
                continue
            header.append("Reader selection: " + anchor.model_dump_json(
                exclude_none=True, exclude={"version"},
            ))
        elif candidate and candidate.source_kind == "pdf" and candidate.explicit_pages:
            pages = candidate.explicit_pages
            parts = [f for f in parts if f.page in pages]
            if not all(any(f.page == n for f in parts) for n in pages):
                reason = "BB_PAGE_MISSING" if candidate.missing_page else "BB_PAGE_NO_TEXT"
                windows[key] = Window("unavailable", error=reason)
                continue
            header.append("Requested pages only: " + ", ".join(map(str, pages)))
        quoted: set[int] = set()
        for quote in given.quotes:
            if quote.source != "material" or quote.id != key:
                continue
            match = next((f for f in parts if (quote.seg is None or f.seg == quote.seg)
                          and quote_in_fragment(quote.text, f.text)), None)
            if not match:
                windows[key] = Window("unavailable", error="BB_QUOTE_UNAVAILABLE")
                break
            quoted.add(match.seg)
        if key in windows:
            continue
        label = "attached material" if key in attached else "mentioned material"
        if key in attached and key in selected:
            label += " and mentioned material"
        prepared[key] = Document(
            key, label, "\n".join(header), parts, frozenset(quoted), exact, pages, region,
        )

    # The two distinct budgets stay independent. A mention pointing at an attachment
    # shares the attachment's window. Keep space for pinned quotes and other references.
    mentions = [doc for key, doc in prepared.items() if key not in attached]
    files = [doc for key, doc in prepared.items() if key in attached]
    reserved = sum(len(q.text) + 500 for q in given.quotes if q.source != "material" or q.id not in keys)
    reserved += sum(1000 for ref in given.mentions if ref.type != "material")
    if given.selection:
        reserved += 8000
    available = max(0, CONTEXT_CHARS - reserved)
    text_bytes = byte_limit * len(mentions) // max(1, len(prepared))
    windows.update(allocate(mentions, available, text_bytes, ITEM_CHARS))
    used = sum(len(window.section.encode()) + 2 for window in windows.values())
    windows.update(allocate(files, ATTACHMENT_CHARS, max(0, byte_limit - used), ATTACHMENT_CHARS))
    if anchor and (doc := prepared.get(anchor.material_id)):
        # The reader selection is pinned like a quote. Keep the usual per-document bounds.
        size = len(doc.region.encode()) + sum(len(f.text.encode()) for f in doc.fragments)
        if selection_limit is not None and size > selection_limit:
            windows[doc.key] = Window("omitted", error="BB_CONTEXT_LIMIT")
        elif windows[doc.key].error == "BB_SELECTION_LIMIT":
            chars = ATTACHMENT_CHARS if doc.key in attached else min(ITEM_CHARS, available)
            windows[doc.key] = doc.fit(chars, 4 * chars)
    return windows
