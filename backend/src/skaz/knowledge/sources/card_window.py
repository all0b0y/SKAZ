"""Read only the requested section and its assets from the original portable HTML.

Ranges refer to an intake-verified snapshot. Retain offsets and digests, never a second
copy of the pictures. A first read of an unindexed old card (or changed inode) prepares
all ranges in one transaction; later calls verify each returned range on the open file.
"""
from __future__ import annotations

import hashlib
import os
import re
import stat
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

from ..library.layout import SERVICE_DIR
from ..service import KnowledgeService
from ..store.records import MaterialRecord
from .document_card import CARD_NAME, MAX_CARD_BYTES
from .pdf import PdfRejected

_SECTIONS = re.compile(rb'<section data-page="([1-9]\d*)"[^>]*>.*?</section>', re.DOTALL)
_ASSETS = re.compile(rb'<image id="(asset-[a-f0-9]{64}|page-visual-[1-9]\d*)"[^>]*?/>')
_FIGURE = re.compile(rb'<figure data-asset="([a-f0-9]{64})"')


class CardChanged(PdfRejected):
    pass


def revision_name(meta: dict[str, object]) -> str:
    """The refreshed representation never overwrites the original portable card."""
    digest = meta.get("stored_sha256")
    if meta.get("card_revision") == 2 and isinstance(digest, str) and re.fullmatch("[a-f0-9]{64}", digest):
        return f"material-{digest}.html"
    return CARD_NAME


def _stamp(file: BinaryIO) -> str:
    info = os.fstat(file.fileno())
    return ":".join(
        str(n) for n in (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
    )


def is_stored_card(record: MaterialRecord | None) -> bool:
    return bool(
        record
        and record.kind in ("pdf", "book")
        and (record.origin or {}).get("display_format") == "document"
    )


@dataclass
class CardWindow:
    kb: KnowledgeService
    material_id: str
    file: BinaryIO
    pages: int
    digest: str
    stamp: str

    def part(self, key: str) -> bytes | None:
        with self.kb.db.read() as conn:
            row = conn.execute(
                "SELECT r.offset,r.size,r.hash FROM card_ranges r JOIN card_heads h "
                "USING(material_id) WHERE r.material_id=? AND r.key=? AND h.digest=? AND h.stamp=?",
                (self.material_id, key, self.digest, self.stamp),
            ).fetchone()
        if row is None:
            return None
        self.file.seek(row[0])
        data = self.file.read(row[1])
        if len(data) != row[1] or hashlib.sha256(data).digest() != row[2]:
            raise CardChanged('The stored material has changed since import.')
        return data

    def html(self, number: int, *, visual: bool = False) -> bytes:
        if not 1 <= number <= self.pages:
            raise PdfRejected(f'Page {number} is outside this document (1–{self.pages}).')
        section = self.part(f'p{number}')
        if section is None:
            raise CardChanged('The stored page index changed. Try opening the page again.')
        keys = list(dict.fromkeys('asset-' + key.decode('ascii') for key in _FIGURE.findall(section)))
        images: list[bytes] = []
        for key in keys:
            image = self.part(key)
            if image is None:
                raise PdfRejected('A stored page illustration is unavailable.')
            images.append(image)
        if visual and (raster := self.part(f'page-visual-{number}')) is not None:
            images.append(raster)
        return b''.join((b'<html><body>', section, b'<svg><defs>', *images, b'</defs></svg></body></html>'))


@contextmanager
def open_card(kb: KnowledgeService, record: MaterialRecord) -> Iterator[CardWindow]:
    root = kb.require().root.resolve()
    directory = root / record.rel_dir / SERVICE_DIR
    if '..' in Path(record.rel_dir).parts or not directory.resolve().is_relative_to(root):
        raise CardChanged('The stored material is outside its authorized folder.')
    if sys.platform != 'win32' and directory.resolve() != directory:
        raise CardChanged('The stored material is outside its authorized folder.')
    name = revision_name(record.origin or {})
    expected = (record.origin or {}).get('stored_sha256')
    if not isinstance(expected, str) or not re.fullmatch('[a-f0-9]{64}', expected):
        raise CardChanged('The document has no verified intake revision.')
    try:
        if sys.platform == 'win32':
            card_path = directory / name
            if directory.is_symlink() or card_path.is_symlink():
                raise OSError('Symlinked card path')
            fd = os.open(card_path, os.O_RDONLY | getattr(os, 'O_BINARY', 0))
        else:
            parent = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=parent)
            finally:
                os.close(parent)
    except OSError as error:
        raise CardChanged('The stored document is missing or not a regular local file.') from error
    with os.fdopen(fd, 'rb', buffering=0) as file:
        info = os.fstat(fd)
        stamp = _stamp(file)
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= MAX_CARD_BYTES:
            raise CardChanged('The stored document is not a readable material card.')
        with kb.db.read() as conn:
            hit = conn.execute('SELECT pages FROM card_heads WHERE material_id=? AND digest=? AND stamp=?',
                               (record.id, expected, stamp)).fetchone()
        if hit is None:
            data = file.read(info.st_size + 1)
            if hashlib.sha256(data).hexdigest() != expected or _stamp(file) != stamp:
                raise CardChanged('The stored material has changed since import.')
            ranges = []
            pages = 0
            view = memoryview(data)
            for pattern in (_SECTIONS, _ASSETS):
                for match in pattern.finditer(data):
                    key = match[1].decode('ascii')
                    if pattern is _SECTIONS:
                        pages += 1
                        if key != str(pages):
                            raise PdfRejected('The stored document has an invalid page index.')
                        key = 'p' + key
                    start, end = match.span()
                    ranges.append(
                        (record.id, key, start, end - start, hashlib.sha256(view[start:end]).digest())
                    )
            if not pages:
                raise PdfRejected('The stored document has no pages.')
            with kb.db.write() as conn:
                conn.execute('DELETE FROM card_heads WHERE material_id=?', (record.id,))
                conn.execute('INSERT INTO card_heads VALUES (?,?,?,?)', (record.id, expected, stamp, pages))
                conn.executemany('INSERT INTO card_ranges VALUES (?,?,?,?,?)', ranges)
            del data, view, ranges
        else:
            pages = hit[0]
        yield CardWindow(kb, record.id, file, pages, expected, stamp)
        if _stamp(file) != stamp:
            raise CardChanged('The stored document changed while the page was being read.')
