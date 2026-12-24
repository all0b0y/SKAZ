"""Files attached to a chat message: what the agent gets with the message and how it reads the rest."""

from __future__ import annotations

import io
import re
import sqlite3
import tempfile
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

from PIL import Image
from pydantic import Field

from ...native_io import disk_call
from ...visual_transport041.runtime import VisualSourceCandidate, _prepare_local_visuals
from ..agents.prompting import untrusted_block
from ..agents.tools import SkazTool, ToolContext, ToolInputError, _Args
from ..chats.context import ATTACHMENT_CHARS
from ..chats.files import ChatFile, ChatFiles, is_chat_file, picture_for_agent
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
MATCHES = 20
#: Of one message, library pictures and attached ones together.
MAX_PICTURES = 20


def file_store(kb: KnowledgeService) -> ChatFiles:
    return ChatFiles(kb.data_dir)


def _marks(file: ChatFile) -> str:
    pages = f", {file.pages} pages" if file.pages else ""
    return f"File “{file.name}” (file_id {file.id}{pages}, {file.characters} characters of text)"


def file_sections(store: ChatFiles, files: Sequence[ChatFile], byte_limit: int) -> tuple[list[str], int]:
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
    for file in files:
        lines = [_marks(file)]
        if file.kind == "picture":
            lines.append("The picture itself is attached to this message.")
        elif file.pictures:
            lines.append(f"A scanned document without a text layer. Its first {len(file.pictures)} pages "
                         "are attached to this message as pictures.")
        end = allowed[file.id]
        if end:
            lines.append(texts[file.id][:end])
        if end < len(texts[file.id]):
            lines.append(f"…[continue reading: call {READ_FILE} with file_id {file.id} and offset {end}]")
        sections.append(untrusted_block("attached file", "\n".join(lines)))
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
    file_id: str = Field(pattern=r"^file-[0-9a-f]{32}$", description="From the attached file block.")
    offset: int = Field(default=0, ge=0, description="First character. Continue with next_offset.")
    find: str | None = Field(default=None, min_length=1, max_length=200, description=(
        "Return only the places with these exact words (any case) and their offsets."))


def _picture_text(store: ChatFiles, file: ChatFile) -> str:
    from ..sources import local_ocr
    from ..sources.document_card import recognize_image

    token = local_ocr.current_budget.set(local_ocr.Budget())
    try:
        pages = [recognize_image(path.read_bytes()) or "" for path in store.pictures(file)]
    finally:
        local_ocr.current_budget.reset(token)
    if len(pages) == 1:
        return pages[0].strip()
    return "\n\n".join(f"[Page {number}]\n{text.strip()}"
                       for number, text in enumerate(pages, 1) if text.strip())


def read_part(store: ChatFiles, file: ChatFile, args: ReadFileArgs) -> dict[str, Any]:
    text = store.text(file)
    source: Literal["text", "recognized"] = "text"
    if not text and file.pictures:
        # A model that cannot see pictures still gets their words, read on this computer.
        text, source = _picture_text(store, file), "recognized"
        if not text:
            raise ToolInputError("There is no readable text in this picture.")
    head: dict[str, Any] = {"status": "ok", "file_id": file.id, "name": file.name, "characters": len(text)}
    if source == "recognized":
        head["note"] = "Text recognized in the picture on this computer. It can contain mistakes."
    if args.find:
        matches: list[dict[str, Any]] = []
        found = re.finditer(re.escape(args.find), text[args.offset:], re.IGNORECASE)
        following = None
        for match in found:
            start = args.offset + match.start()
            if len(matches) == MATCHES:
                following = start
                break
            matches.append({"offset": start, "text": text[max(0, start - 160):start + len(args.find) + 240]})
        return {**head, "matches": matches, "next_offset": following}
    if args.offset >= len(text):
        raise ToolInputError(f"This file ends at character {len(text)}.")
    part = text[args.offset:args.offset + PART]
    end = args.offset + len(part)
    return {**head, "offset": args.offset, "text": part, "next_offset": end if end < len(text) else None}


def read_file_tool(kb: KnowledgeService, turn: Callable[[str], RunRef | None]) -> SkazTool:
    def read(run_id: str, args: ReadFileArgs) -> dict[str, Any]:
        ref = turn(run_id)
        if ref is None:
            raise ToolInputError("This chat turn is no longer active.")
        store = file_store(kb)
        file = store.get(args.file_id) if args.file_id in chat_file_ids(kb, ref.chat_id) else None
        if file is None:
            raise ToolInputError("This file is not attached to this chat.")
        try:
            return read_part(store, file, args)
        except OSError:
            raise ToolInputError("The saved copy of this file is no longer available.") from None

    async def run(context: ToolContext | None, args: ReadFileArgs) -> dict[str, Any]:
        if context is None:
            raise ToolInputError("This chat turn is no longer active.")
        return await disk_call(read, context.run_id, args)

    return SkazTool(
        READ_FILE,
        "Read or search the text of a file the user attached to a message in this chat. The message "
        "already has the beginning of the file: use this for the rest, for exact places (find), or for "
        "the words in a picture you cannot see. Attached files are not in the library.",
        ReadFileArgs, run=run, timeout_s=60.0, untrusted_result=True, user_file=True,
    )
