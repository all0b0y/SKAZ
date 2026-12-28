"""Files given to an agent in a chat message without adding them to the library.

SKAZ keeps its own copy, because the original can move or change while the message waits in a queue,
and prepares it once: text for documents, a picture without location data for images. The id depends
on the content and the name, so the same file sent again is the same id.
"""

from __future__ import annotations

import hashlib
import io
import json
import re
import shutil
import tempfile
import threading
import time
from collections.abc import Collection, Iterator, Sequence
from contextlib import suppress
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Literal

from PIL import Image, ImageOps, UnidentifiedImageError

from ..sources.guard.invisible import clean_invisible
from ..sources.intake import SourceRejected, decode_text_file, looks_binary
from ..sources.native_intake041.docx import extract_docx
from ..sources.native_intake041.formats import SPEECH_EXTENSIONS
from ..sources.native_intake041.images import _validate_dimensions
from ..sources.native_intake041.trusted import FILE_CHANGED_MESSAGE, read_bounded_bytes
from ..sources.office_text import pptx_slides, xlsx_sheets
from ..sources.paths import given_path, resolved_file
from ..sources.pdf import PdfRejected, extract_pdf
from ..sources.presentation import presentation_pdf
from .file_formats import markup_text, rtf_text

FOLDER = "chat-files"
MAX_DOCUMENT_BYTES = 200 * 1024 * 1024
MAX_TEXT_BYTES = 32 * 1024 * 1024
MAX_PICTURE_BYTES = 64 * 1024 * 1024
#: Providers scale larger pictures down themselves, after a slower upload.
PICTURE_EDGE = 2048
SENT_AS_IS_BYTES = 4 * 1024 * 1024
SCANNED_PAGES = 10
_OCR_LOCKS = tuple(threading.Lock() for _ in range(32))
#: A draft can wait, but not forever.
UNUSED_SECONDS = 30 * 24 * 60 * 60
PICTURES = {".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".gif", ".bmp", ".tif", ".tiff"}
_AS_IS = {"PNG": ".png", "JPEG": ".jpg", "WEBP": ".webp"}
_FORMATS = ("PNG", "JPEG", "WEBP", "GIF", "BMP", "TIFF", "HEIF")
_ID = re.compile(r"file-[0-9a-f]{32}\Z")
NEEDS_TRANSCRIPT = "Audio and video need a transcript first. Add this file to Materials."
NOT_READABLE = "SKAZ can't read this kind of file yet."
NO_TEXT = "This file has no readable text."


@dataclass(frozen=True)
class ChatFile:
    id: str
    name: str
    size: int
    kind: Literal["picture", "document"]
    sha256: str
    original: str
    #: What the agent sees as pictures: the image itself or the first pages of a scanned PDF.
    pictures: tuple[str, ...] = ()
    characters: int = 0
    pages: int | None = None
    # Spans of native page text in text.txt. A missing span calls for OCR.
    spans: tuple[tuple[int, int] | None, ...] = ()

    @property
    def scans(self) -> list[int]:
        if self.spans:
            return [n for n, span in enumerate(self.spans, 1) if span is None]
        return list(range(1, (self.pages or 0) + 1)) if self.pictures else []


def is_chat_file(item_id: str) -> bool:
    return _ID.match(item_id) is not None


def picture_for_agent(data: bytes) -> tuple[bytes, str]:
    """A picture every agent accepts. Camera metadata, which can hold a location, never leaves SKAZ."""
    try:
        with Image.open(io.BytesIO(data), formats=_FORMATS) as source:
            _validate_dimensions(*source.size)
            suffix = _AS_IS.get(source.format or "")
            if (suffix and len(data) <= SENT_AS_IS_BYTES and max(source.size) <= PICTURE_EDGE
                    and not source.getexif() and not any("xmp" in str(key).lower() for key in source.info)
                    and not getattr(source, "is_animated", False)):
                source.load()
                return data, suffix
            image = ImageOps.exif_transpose(source)
            image.thumbnail((PICTURE_EDGE, PICTURE_EDGE), Image.Resampling.LANCZOS)
            output = io.BytesIO()
            if image.has_transparency_data or source.format in ("PNG", "GIF", "BMP"):
                # Screenshots and drawings: no compression marks around small letters.
                clean = image.convert("RGBA" if image.has_transparency_data else "RGB")
                clean.info.clear()
                clean.save(output, "PNG", optimize=False)
                if output.tell() <= SENT_AS_IS_BYTES:
                    return output.getvalue(), ".png"
                flat = Image.new("RGB", clean.size, "white")
                flat.paste(clean, mask=clean.getchannel("A") if clean.mode == "RGBA" else None)
                output = io.BytesIO()
                image = flat
            image.convert("RGB").save(output, "JPEG", quality=90)
            return output.getvalue(), ".jpg"
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as error:
        raise SourceRejected("This picture is damaged and can't be opened.") from error


def _picture(data: bytes) -> bool:
    try:
        with Image.open(io.BytesIO(data), formats=_FORMATS):
            return True
    except (UnidentifiedImageError, OSError, ValueError, SyntaxError):
        return False
    except Image.DecompressionBombError as error:
        raise SourceRejected("This picture is too large.") from error


def _scanned_pages(data: bytes, pages: Sequence[int]) -> Iterator[bytes]:
    import pypdfium2 as pdfium  # type: ignore[import-untyped]

    from ..sources.document_card import _PDFIUM_LOCK

    with _PDFIUM_LOCK, pdfium.PdfDocument(data) as document:
        for number in pages:
            page = document[number - 1]
            scale = min(3.0, PICTURE_EDGE / max(*page.get_size(), 1))
            output = io.BytesIO()
            page.render(scale=scale).to_pil().convert("RGB").save(output, "JPEG", quality=88)
            yield output.getvalue()


@dataclass
class _Content:
    text: str = ""
    pages: int | None = None
    spans: tuple[tuple[int, int] | None, ...] = ()


def _document(data: bytes, suffix: str) -> _Content:
    """Readable text with page, slide and sheet marks. Hidden text is dropped, as in the library."""
    if suffix == ".pdf":
        pdf = extract_pdf(data)
        by_page: dict[int, list[str]] = {}
        for paragraph in pdf.paragraphs:
            if paragraph.page:
                by_page.setdefault(paragraph.page, []).append(paragraph.text)
        spans: list[tuple[int, int] | None] = []
        body = io.StringIO()
        for number in range(1, pdf.page_count + 1):
            if number not in by_page:
                spans.append(None)
                continue
            if body.tell():
                body.write("\n\n")
            start = body.tell()
            body.write(f"[Page {number}]\n\n" + "\n\n".join(by_page[number]))
            spans.append((start, body.tell()))
        return _Content(body.getvalue(), pdf.page_count, tuple(spans))
    if suffix in (".docx", ".pptx", ".xlsx", ".xlsm") and data.startswith(b"\xd0\xcf\x11\xe0"):
        raise SourceRejected("This Office file is password-protected. Remove the password first.")
    if suffix == ".docx":
        return _Content("\n\n".join(item.text for item in extract_docx(data).paragraphs))
    hidden: set[int] = set()
    if suffix == ".pptx":
        slides = pptx_slides(data, hidden=hidden)
        return _Content(clean_invisible("\n\n".join(
            f"[Slide {number}]{' (hidden)' if number in hidden else ''}\n{text}"
            for number, text in enumerate(slides, 1) if text)).text, len(slides))
    if suffix in (".xlsx", ".xlsm"):
        return _Content(clean_invisible("\n\n".join(
            f"[Sheet “{name}”{' (hidden)' if number in hidden else ''}: row number, then tab-separated "
            f"cells. A date may be a serial number.]\n{text}"
            for number, (name, text) in enumerate(xlsx_sheets(data, hidden=hidden), 1) if text)).text)
    if len(data) > MAX_TEXT_BYTES:
        raise SourceRejected(f"This file is larger than {MAX_TEXT_BYTES // (1024 * 1024)} MB.")
    if suffix == ".rtf":
        return _Content(clean_invisible(rtf_text(data)).text)
    if looks_binary(data):
        raise SourceRejected(NOT_READABLE)
    text = decode_text_file(data)
    if suffix in (".htm", ".html", ".xhtml", ".fb2"):
        text = markup_text(text, suffix)
    return _Content(clean_invisible(text).text)


class ChatFiles:
    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self.root = data_dir / FOLDER

    def add(self, path: str, *, name: str | None = None, expected_size: int | None = None) -> ChatFile:
        checked = given_path(path, SourceRejected)
        display = (name or checked.name).strip()
        if not display or len(display) > 255 or re.search(r"[/\\\x00-\x1f]", display):
            raise SourceRejected("Invalid selected file name.")
        suffix = Path(display).suffix.lower()
        if suffix in SPEECH_EXTENSIONS:
            raise SourceRejected(NEEDS_TRANSCRIPT)
        resolved, _info = resolved_file(checked, self.data_dir, SourceRejected)
        data = read_bounded_bytes(
            resolved, max_bytes=MAX_PICTURE_BYTES if suffix in PICTURES else MAX_DOCUMENT_BYTES)
        if expected_size is not None and len(data) != expected_size:
            raise SourceRejected(FILE_CHANGED_MESSAGE)
        return self.add_bytes(data, display)

    def add_bytes(self, data: bytes, name: str) -> ChatFile:
        digest = hashlib.sha256(data).hexdigest()
        identity = "file-" + hashlib.sha256(f"{digest}\0{name}".encode()).hexdigest()[:32]
        existing = self.get(identity)
        if existing is not None:
            # The same file in a new draft starts its waiting time again.
            with suppress(OSError):
                (self.root / identity / "meta.json").touch()
            return existing
        suffix = Path(name).suffix.lower()
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        work = Path(tempfile.mkdtemp(prefix=".new-", dir=self.root))
        try:
            original = "original" + (suffix if re.fullmatch(r"\.[a-z0-9]{1,16}", suffix) else "")
            pictures: list[str] = []
            content = _Content()
            image = suffix in PICTURES or (not suffix and _picture(data))
            if image:
                if len(data) > MAX_PICTURE_BYTES:
                    raise SourceRejected("This picture is too large.")
                picture, extension = picture_for_agent(data)
                pictures.append("picture" + extension)
                (work / pictures[0]).write_bytes(picture)
            else:
                try:
                    if suffix == ".key":
                        rendered = presentation_pdf(data, suffix)
                        (work / "slides.pdf").write_bytes(rendered)
                    else:
                        rendered = data
                    content = _document(rendered, ".pdf" if suffix == ".key" else suffix)
                except PdfRejected as error:
                    raise SourceRejected(error.message) from error
                scans = [n for n, span in enumerate(content.spans, 1) if span is None][:SCANNED_PAGES]
                if scans:
                    for number, page in zip(scans, _scanned_pages(rendered, scans), strict=True):
                        pictures.append(f"page-{number}.jpg")
                        (work / pictures[-1]).write_bytes(page)
                if not content.text.strip() and not pictures:
                    raise SourceRejected(NO_TEXT)
            (work / original).write_bytes(data)
            (work / "text.txt").write_text(content.text, encoding="utf-8")
            entry = ChatFile(identity, name, len(data), "picture" if image else "document",
                             digest, original, tuple(pictures), len(content.text), content.pages,
                             content.spans)
            (work / "meta.json").write_text(json.dumps(asdict(entry), ensure_ascii=False), encoding="utf-8")
            for item in work.iterdir():
                item.chmod(0o600)
            try:
                work.rename(self.root / identity)
            except OSError:
                if (ready := self.get(identity)) is None:  # another window did not add the same file
                    raise
                return ready
            return entry
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def get(self, file_id: str) -> ChatFile | None:
        if not is_chat_file(file_id):
            return None
        try:
            raw = json.loads((self.root / file_id / "meta.json").read_text(encoding="utf-8"))
            spans = tuple(tuple(span) if span else None for span in raw.get("spans", ()))
            entry = ChatFile(**{**raw, "pictures": tuple(raw["pictures"]), "spans": spans})
        except (OSError, ValueError, TypeError, KeyError):
            return None
        return entry if entry.id == file_id else None

    def text(self, file: ChatFile) -> str:
        return (self.root / file.id / "text.txt").read_text(encoding="utf-8")

    def pictures(self, file: ChatFile) -> list[Path]:
        return [self.root / file.id / name for name in file.pictures]

    def original(self, file: ChatFile) -> bytes:
        data = (self.root / file.id / file.original).read_bytes()
        if hashlib.sha256(data).hexdigest() != file.sha256:
            raise SourceRejected("The saved copy of this file has changed. Attach it again.")
        return data

    def unread_scans(self, file: ChatFile, pages: Sequence[int]) -> list[int]:
        root = self.root / file.id
        return [number for number in pages if not (root / f"ocr-{number}.txt").is_file()]

    def recognized(self, file: ChatFile, numbers: Sequence[int]) -> dict[int, str]:
        """Cache even empty readings. Independent calls can share the same saved copy."""
        from ..sources import local_ocr
        from ..sources.document_card import recognize_image

        root = self.root / file.id
        texts: dict[int, str] = {}
        with _OCR_LOCKS[hash(file.id) % len(_OCR_LOCKS)]:
            token = local_ocr.current_budget.set(local_ocr.Budget())
            try:
                missing: list[int] = []

                def recognize(number: int, image: bytes) -> None:
                    result = recognize_image(image)
                    if result is None:
                        return
                    words = clean_invisible(result).text.strip()
                    with tempfile.NamedTemporaryFile(dir=root, delete=False) as draft:
                        draft.write(words.encode())
                    Path(draft.name).replace(root / f"ocr-{number}.txt")
                    texts[number] = words

                for number in numbers:
                    path = root / f"ocr-{number}.txt"
                    if path.is_file():
                        texts[number] = path.read_text(encoding="utf-8")
                        continue
                    picture = file.pictures[0] if file.kind == "picture" else f"page-{number}.jpg"
                    if picture in file.pictures:
                        recognize(number, (root / picture).read_bytes())
                    else:
                        missing.append(number)
                if missing:
                    pdf = ((root / "slides.pdf").read_bytes() if file.original.endswith(".key")
                           else self.original(file))
                    # Release the shared PDFium lock before invoking OCR.
                    rendered = list(_scanned_pages(pdf, missing))
                    for number, image in zip(missing, rendered, strict=True):
                        recognize(number, image)
            finally:
                local_ocr.current_budget.reset(token)
        return texts

    def remove(self, file_ids: Collection[str]) -> None:
        for file_id in file_ids:
            if is_chat_file(file_id):
                shutil.rmtree(self.root / file_id, ignore_errors=True)

    def drop_old_renders(self) -> None:
        """Pictures of library pages can always be made again."""
        limit = time.time() - UNUSED_SECONDS
        for path in (self.root / "library").glob("*"):
            with suppress(OSError):
                if path.stat().st_mtime < limit:
                    path.unlink()

    def unused(self, used: Collection[str], *, now: float | None = None) -> list[str]:
        """Files no message refers to, once a forgotten draft could have been sent."""
        if not self.root.is_dir():
            return []
        limit = (time.time() if now is None else now) - UNUSED_SECONDS
        found: list[str] = []
        for folder in self.root.iterdir():
            if not is_chat_file(folder.name) or folder.name in used:
                continue
            with suppress(OSError):
                if (folder / "meta.json").stat().st_mtime < limit:
                    found.append(folder.name)
        return found
