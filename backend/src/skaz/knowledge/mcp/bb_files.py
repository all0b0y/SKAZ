"""Files attached to a chat message: what the agent gets with the message and how it reads the rest."""

from __future__ import annotations

import hashlib
import io
import sqlite3
import tempfile
import threading
from collections import deque
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import TYPE_CHECKING, Any

from PIL import Image
from pydantic import Field

from ...native_io import disk_call
from ...visual_transport041.runtime import VisualSourceCandidate, _prepare_local_visuals
from ..agents.prompting import untrusted_block
from ..agents.tools import (
    DEFAULT_MAX_OUTPUT_BYTES,
    SkazTool,
    ToolContext,
    ToolInputError,
    _Args,
    render,
    size,
)
from ..chats.context import ATTACHMENT_CHARS
from ..chats.file_search import excerpts
from ..chats.files import SCANNED_PAGES, ChatFile, ChatFiles, _document, is_chat_file, picture_for_agent
from ..errors import KnowledgeError, NotFound
from ..library.library import INBOX_ID
from ..service import KnowledgeService
from ..sources.duplicates import content_hash
from ..sources.intake import SourceRejected
from ..sources.native_intake041.formats import DOCUMENT_EXTENSIONS, IMAGE_EXTENSIONS
from ..sources.service import IntakeResult, SourceService

if TYPE_CHECKING:
    from ..permissions.store import RunRef

READ_FILE = "skaz_read_file"
PART = 16_000
#: Of one message, library pictures and attached ones together.
MAX_PICTURES = 20


def _is_table(file: ChatFile) -> bool:
    return file.original.endswith((".csv", ".tsv"))


def file_store(kb: KnowledgeService) -> ChatFiles:
    return ChatFiles(kb.data_dir)


def _marks(file: ChatFile) -> str:
    pages = f", {file.pages} pages" if file.pages else ""
    return f"File “{file.name}” (file_id {file.id}{pages}, {file.characters} characters of text)"


def file_sections(store: ChatFiles, files: Sequence[ChatFile], byte_limit: int, *,
                  text_only: bool = False) -> tuple[list[str], int]:
    """Whole texts while they fit. Long files share what is left and say where to go on reading."""
    texts = {file.id: store.text(file) for file in files}
    chars, room = ATTACHMENT_CHARS, max(0, byte_limit)
    allowed: dict[str, int] = {}
    waiting = sorted(texts, key=lambda key: len(texts[key].encode()))
    while waiting:
        key = waiting.pop(0)
        share, bytes_share = chars // (len(waiting) + 1), room // (len(waiting) + 1)
        part = texts[key][:share].encode()[:bytes_share].decode(errors="ignore")
        allowed[key] = len(part)
        chars -= len(part)
        room -= len(part.encode())
    sections: list[str] = []
    remaining = 0 if text_only else MAX_PICTURES
    for file in files:
        lines = [untrusted_block("file details", _marks(file))]
        sent = min(remaining, len(file.pictures))
        remaining -= sent
        if file.kind == "picture" and sent:
            lines.append("The picture itself is attached to this message.")
        elif scans := file.scans:
            if sent:
                lines.append("Scanned page" + ("s " if sent > 1 else " ")
                             + ", ".join(map(str, scans[:sent])) + " attached as pictures.")
            if sent < len(scans):
                lines.append(f"Scans from page {scans[sent]} are not attached. "
                             f"Call {READ_FILE} with file_id {file.id} and page {scans[sent]}.")
        end = allowed[file.id]
        if end < len(texts[file.id]) and _is_table(file):
            end = texts[file.id].rfind("\n", 0, end) + 1 or end
        if end:
            lines.append(untrusted_block("attached file", texts[file.id][:end]))
        if end < len(texts[file.id]):
            lines.append(f"…[continue reading: call {READ_FILE} with file_id {file.id} and offset {end}]")
        sections.append("\n".join(lines))
    return sections, max(0, room)


# -- pictures of library materials -------------------------------------------------


def deliverable(candidate: VisualSourceCandidate) -> bool:
    """Whether a picture of this source can be made here. Rendering itself waits for the send."""
    if not candidate.permitted or candidate.missing_page:
        return False
    return candidate.source_kind in ("image", "pdf")


def library_pictures(sources: SourceService, store: ChatFiles, shown: Sequence[VisualSourceCandidate],
                     query: str) -> tuple[list[tuple[Path, str]], dict[str, str]]:
    """Files with the pictures of permitted sources, and why a source has none."""
    made: list[tuple[Path, str]] = []
    failed: dict[str, str] = {}
    folder = store.root / "library"
    for candidate in shown:
        if not deliverable(candidate):
            continue
        try:
            for item in _prepare_local_visuals(sources, candidate, query=query):
                data, suffix = picture_for_agent(item.data)
                folder.mkdir(mode=0o700, parents=True, exist_ok=True)
                path = folder / (content_hash(data) + suffix)
                if not path.is_file():
                    draft = path.with_name("." + path.name)
                    draft.write_bytes(data)
                    draft.chmod(0o600)
                    draft.replace(path)
                path.touch()
                page = item.locator.page
                label = candidate.title + (f", page {page}" if page else "")
                if (path, label) not in made:
                    made.append((path, label))
        except (KnowledgeError, OSError, ValueError) as error:
            failed[candidate.material_id] = error.message if isinstance(error, KnowledgeError) else (
                "The picture could not be read.")
    return made, failed


# -- which chats use a file ----------------------------------------------------------


def _attached(connection: sqlite3.Connection, chat_id: str | None = None) -> set[str]:
    rows = connection.execute(
        "SELECT DISTINCT file.value AS id FROM bb_chat_turn_inputs t "
        "JOIN json_each(t.user_input, '$.attachments') file "
        "WHERE json_valid(t.user_input) AND (? IS NULL OR t.chat_id = ?)", (chat_id, chat_id),
    ).fetchall()
    return {str(row["id"]) for row in rows if is_chat_file(str(row["id"]))}


def chat_file_ids(kb: KnowledgeService, chat_id: str | None = None) -> set[str]:
    with kb.db.read() as connection:
        return _attached(connection, chat_id)


def forget_files(kb: KnowledgeService, candidates: set[str]) -> None:
    """Remove the copies that only a deleted chat used, and the ones nobody sent for a month."""
    used = chat_file_ids(kb)
    store = file_store(kb)
    store.remove((candidates - used) | set(store.unused(used)))
    store.drop_old_renders()


def thumbnail(kb: KnowledgeService, file_id: str) -> bytes:
    store = file_store(kb)
    file = store.get(file_id)
    if file is None or not file.pictures:
        raise NotFound("This file has no picture.")
    try:
        with Image.open(store.pictures(file)[0]) as picture:
            picture.thumbnail((320, 320), Image.Resampling.LANCZOS)
            output = io.BytesIO()
            picture.convert("RGBA" if picture.has_transparency_data else "RGB").save(output, "PNG")
            return output.getvalue()
    except (OSError, ValueError) as error:
        raise NotFound("This picture is no longer available.") from error


def save_to_library(kb: KnowledgeService, sources: SourceService, file_id: str) -> IntakeResult:
    store = file_store(kb)
    file = store.get(file_id)
    if file is None:
        raise NotFound("The saved copy of this file is no longer available.")
    title = Path(file.name).stem or file.name
    if Path(file.name).suffix.lower() not in DOCUMENT_EXTENSIONS | IMAGE_EXTENSIONS:
        text = store.text(file)
        if not text:
            raise SourceRejected("Materials can't keep this kind of file.")
        return sources.add_text(text, INBOX_ID, title, to_wiki=False)
    # Imports refuse paths inside SKAZ's own data. Give them the original under its own name.
    with tempfile.TemporaryDirectory(prefix="skaz-chat-file-") as folder:
        path = Path(folder) / file.name
        path.write_bytes(store.original(file))
        return sources.add_file(path, INBOX_ID, image_ocr=True)


# -- the tool ------------------------------------------------------------------------


class ReadFileArgs(_Args):
    file_id: str | None = Field(default=None, max_length=120, description="Omit to list this chat's files.")
    offset: int = Field(default=0, ge=0, description="Original character offset. Continue with next_offset.")
    page: int | None = Field(default=None, ge=1, description="First PDF page (1-based), up to ten at a time.")
    find: str | None = Field(default=None, min_length=1, max_length=200,
                             description="Find words, ignoring case, ё/е and differences in whitespace.")


@dataclass
class _Batch:
    pages: Sequence[int]
    following: int | None
    previous_hits: int = 0
    failed: tuple[int, ...] = ()


@dataclass
class _Search:
    """Keep page numbers only. A second search or a page read can fill OCR gaps between offsets."""
    lock: threading.Lock = field(default_factory=threading.Lock)
    remaining: deque[int] = field(default_factory=deque)
    batches: dict[int | None, _Batch] = field(default_factory=dict)
    hits: int = 0

    def batch(self, store: ChatFiles, file: ChatFile, args: ReadFileArgs,
              spans: Sequence[tuple[int, int] | None]) -> _Batch:
        if args.offset and args.page in self.batches:
            return self.batches[args.page]
        if args.page is None:
            self.batches.clear()
            self.hits = 0
            scans = [n for n, span in enumerate(spans, 1) if not span]
            unread = store.unread_scans(file, scans)
            self.remaining = deque(unread[SCANNED_PAGES:])
            later = set(self.remaining)
            pages: Sequence[int] = [n for n in range(1, len(spans) + 1) if n not in later]
        elif self.remaining and args.page == self.remaining[0]:
            pages = [self.remaining.popleft() for _ in range(min(SCANNED_PAGES, len(self.remaining)))]
        else:
            # A direct page selection, independent of an unscoped search.
            end = min(args.page + SCANNED_PAGES, len(spans) + 1)
            return _Batch(range(args.page, end), end if end <= len(spans) else None)
        batch = _Batch(pages, self.remaining[0] if self.remaining else None, self.hits)
        self.batches[args.page] = batch
        return batch


@lru_cache(maxsize=64)
def _search(folder: Path, chat: str, query: str) -> _Search:
    return _Search()


def _page_text(store: ChatFiles, file: ChatFile, text: str, args: ReadFileArgs, head: dict[str, Any],
               search: _Search) -> tuple[str, _Batch]:
    if not file.pages or not file.original.endswith((".pdf", ".key")):
        raise ToolInputError("This file has no PDF pages. Read it without page.")
    if args.page and args.page > file.pages:
        raise ToolInputError(f"This file has {file.pages} pages.")
    spans = file.spans
    if not spans:  # Legacy copies predate page boundaries. Never infer them from user-written labels.
        if not text:
            spans = (None,) * file.pages
        else:
            native = _document(store.original(file), ".pdf")
            spans, text = native.spans, native.text
    if args.find:
        batch = search.batch(store, file, args, spans)
    else:
        first = args.page or 1
        last = min(first + SCANNED_PAGES - 1, file.pages)
        batch = _Batch(range(first, last + 1), last + 1 if last < file.pages else None)
    scans = [n for n in batch.pages if not spans[n - 1]]
    words = store.recognized(file, [n for n in scans if n not in batch.failed])
    batch.failed = tuple(n for n in scans if n not in words)
    lines = []
    for n in batch.pages:
        span = spans[n - 1]
        lines.append(text[slice(*span)] if span else f"[Page {n}]\n{words.get(n, '')}")
    note = (f"Searched {len(batch.pages)} pages of {file.pages} in this part."
            if args.find else f"Pages {batch.pages[0]}–{batch.pages[-1]} of {file.pages}.")
    if words:
        note += " Scanned text was recognized locally and may contain mistakes."
    if blank := [str(n) for n in scans if words.get(n) == ""]:
        note += " No readable text on pages " + ", ".join(blank[:SCANNED_PAGES])
        note += f" and {len(blank) - SCANNED_PAGES} more." if len(blank) > SCANNED_PAGES else "."
    if batch.failed:
        note += " Recognition failed on pages " + ", ".join(map(str, batch.failed)) + ". Retry those pages."
    if batch.following and search.batches.get(args.page) is batch:
        note += f" Scans remain. Continue the same search with page {batch.following} after next_offset."
    head.update(note=note, next_page=batch.following)
    return "\n\n".join(lines), batch


def _fits(payload: dict[str, Any]) -> bool:
    return size(render(READ_FILE, payload)) <= DEFAULT_MAX_OUTPUT_BYTES


def read_part(store: ChatFiles, file: ChatFile, args: ReadFileArgs, *, chat: str = "") -> dict[str, Any]:
    if args.find and file.scans:
        search = _search(store.root / file.id, chat, hashlib.sha256(args.find.encode()).hexdigest())
        with search.lock:
            return _part(store, file, args, search)
    return _part(store, file, args, _Search())


def _part(store: ChatFiles, file: ChatFile, args: ReadFileArgs, search: _Search) -> dict[str, Any]:
    text = store.text(file)
    head: dict[str, Any] = {"status": "ok", "file_id": file.id, "name": file.name}
    batch = None
    search_all = bool(args.find and args.page is None and file.scans)
    if args.page is not None or (not text and file.pages) or search_all:
        text, batch = _page_text(store, file, text, args, head, search)
    elif not text and file.kind == "picture":
        reading = store.recognized(file, [1])
        if 1 not in reading:
            raise ToolInputError("Picture recognition failed. Try reading the file again.")
        text = reading[1]
        if not text:
            raise ToolInputError("There is no readable text in this picture.")
        head["note"] = "Text recognized locally. It can contain mistakes."
    elif file.scans:
        head.update(next_page=file.scans[0],
                    note=f"Native text only. Use page for scans ({file.pages} pages).")
    head["characters"] = len(text)
    if args.find:
        result = {**head, **excerpts(text, args.find, args.offset,
                                    table=_is_table(file))}
        if batch and search.batches.get(args.page) is batch:
            result["total"] += batch.previous_hits
            if not args.offset:
                search.hits = result["total"]
        matches = result["matches"]
        while len(matches) > 1 and not _fits(result):
            result["next_offset"] = matches.pop()["first"]
        for item in matches:
            item.pop("first")
        return result
    if args.offset >= len(text):
        raise ToolInputError(f"This file ends at character {len(text)}.")

    table = _is_table(file)
    total = text.count("\n") + (not text.endswith("\n"))

    def part(start: int, end: int) -> dict[str, Any]:
        # An agent adds the pages up in its own code. The row numbers show it a gap or an overlap.
        rows = {"rows": {"from": text.count("\n", 0, start) + 1,
                         "to": text.count("\n", 0, end - 1) + 1, "total": total}} if table else {}
        return {**head, **rows, "offset": start, "text": text[start:end],
                "next_offset": end if end < len(text) else None}

    def page(start: int) -> dict[str, Any]:
        low, high = start, min(len(text), start + PART)
        if _fits(part(start, high)):
            low = high
        while low < high:
            mid = (low + high + 1) // 2
            if _fits(part(start, mid)):
                low = mid
            else:
                high = mid - 1
        if table and low < len(text):
            # Only a row longer than a page is ever cut.
            low = text.rfind("\n", start, low) + 1 or low
        return part(start, low)

    if table and args.offset and text[args.offset - 1] != "\n":
        head["note"] = ("This page starts inside a row. Unless next_offset led here, start at 0 and "
                        "pass each next_offset exactly, or rows repeat.")
    return page(args.offset)


def conversation_files(db: sqlite3.Connection, chat: str) -> list[str]:
    # A continuation receives a frozen subset of its parent's accessible files at bind time.
    # Later sends by a parent cannot expand the selection. Local questions count only once sent.
    rows = db.execute(
        "SELECT f.value FROM bb_chat_continuations c JOIN json_each(c.shared_files) f "
        "WHERE c.chat_id=? AND c.include_history=1 "
        "UNION ALL SELECT value FROM ("
        "SELECT f.value FROM bb_chat_turn_inputs t JOIN json_each(t.user_input, '$.attachments') f "
        "WHERE t.chat_id=? AND json_valid(t.user_input) AND t.dispatched_at IS NOT NULL "
        "ORDER BY t.id, f.key)",
        (chat, chat),
    )
    return list(dict.fromkeys(str(row[0]) for row in rows if is_chat_file(str(row[0]))))


def read_file_tool(kb: KnowledgeService, turn: Callable[[str], RunRef | None]) -> SkazTool:
    def read(context: ToolContext, args: ReadFileArgs) -> dict[str, Any]:
        ref = turn(context.run_id)
        if ref is None or (context.message_id and ref.message_id.lower() != context.message_id.lower()):
            raise ToolInputError("This chat turn is no longer active.")
        store = file_store(kb)
        with kb.db.read() as db:
            ids = conversation_files(db, ref.chat_id)
        file = store.get(args.file_id) if args.file_id and args.file_id in ids else None
        if file is None:
            files = [{"file_id": entry.id, "name": entry.name, "characters": entry.characters,
                      "pages": entry.pages} for key in ids if (entry := store.get(key))]
            listing = {"status": "ok", "files": files}
            if args.file_id is not None:
                raise ToolInputError("This file is not attached to this chat.\n" + render(READ_FILE, listing))
            return listing
        try:
            return read_part(store, file, args, chat=ref.chat_id)
        except (OSError, KnowledgeError):
            raise ToolInputError("The saved copy of this file is no longer available.") from None

    async def run(context: ToolContext | None, args: ReadFileArgs) -> dict[str, Any]:
        if context is None:
            raise ToolInputError("This chat turn is no longer active.")
        return await disk_call(read, context, args)

    return SkazTool(
        READ_FILE,
        "List this chat's attachments with no arguments. Give file_id to read text or find whole lines. "
        "Start at 0 and pass each next_offset exactly, or text repeats. A table comes in whole rows with "
        "their numbers: check your count against rows.total, header included. "
        "For PDFs including scans, use page and next_page. "
        "Picture text is recognized locally and can contain mistakes. Files are outside the library.",
        ReadFileArgs, run=run, timeout_s=60.0, untrusted_result=True, user_file=True,
    )
