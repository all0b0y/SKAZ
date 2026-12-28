"""Exact duplicates before ingest (N2 decision 2(1)): the same DOI, address or file already in the library.

A duplicate is found by code before anything is stored or sent to an agent, so a second add
neither makes a second material nor starts ingest (no budget spent): the add answers with the
material that is already there ("This is already in your library · Open it").

What counts as the same (deliberately conservative — a near-miss is a new material, never a
wrong "you have this"):

* **Address** (``url_key``): scheme and host compared case-insensitively, a default port, a
  ``#fragment`` and one trailing ``/`` of the path ignored; the query is kept, the scheme is kept
  (``http`` and ``https`` stay different pages).
* **DOI** (``doi_of``): a ``doi.org`` link or a publisher path ``…/doi/[abs|full|pdf/]10.…``;
  DOIs are case-insensitive. There is no separate DOI import: a DOI arrives as a link.
* **Content** (``content_hash``): SHA-256 of the file's bytes (or of a fetched PDF/page), kept in
  the material's origin (``origin.sha256``) from now on (speech imports too, hashed in chunks).
  Documents added before that are compared through the original kept in their ``.skaz/`` folder —
  only when its size is the same, so no other file is read; recordings and imports keep no such
  original and are not searched for one.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from ..index.keys import doi_of as doi_of
from ..index.keys import url_key as url_key
from ..library.layout import SERVICE_DIR
from ..service import KnowledgeService

DuplicateReason = Literal["doi", "url", "content"]
_CHUNK = 1 << 20


@dataclass(frozen=True)
class Duplicate:
    material_id: str
    title: str
    reason: DuplicateReason


def content_hash(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def file_digest(path: Path) -> str:
    """SHA-256 of a file read in chunks (a long recording is never held in memory)."""
    return _file_hash(path)


def _file_hash(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(_CHUNK):
            digest.update(chunk)
    return digest.hexdigest()


@dataclass(frozen=True)
class _LegacyDocument:
    id: str
    title: str
    rel_dir: str


def _original_matches(kb: KnowledgeService, record: _LegacyDocument, digest: str, size: int) -> bool:
    """A material from before ``origin.sha256``: its kept original, read only when the size matches."""
    try:
        directory = kb.require().root / record.rel_dir / SERVICE_DIR
        for path in directory.glob("original.*"):
            if path.is_file() and path.stat().st_size == size and _file_hash(path) == digest:
                return True
    except OSError:
        return False
    return False


def find_duplicate(kb: KnowledgeService, *, urls: Iterable[str | None] = (),
                   content: bytes | None = None, digest: str | None = None,
                   size: int | None = None) -> Duplicate | None:
    """The material already in the library with the same DOI, address or content, if any.

    The whole library is searched (one library, whatever the folder). A DOI match wins over an
    address match, an address match over a content match. ``digest``: the content's SHA-256 when
    the caller already hashed the bytes. Supplying the byte size also checks pre-hash documents.
    """
    wanted = [url for url in urls if url]
    dois = {doi for doi in map(doi_of, wanted) if doi}
    keys = {key for key in map(url_key, wanted) if key}
    if content is not None:
        digest = content_hash(content)
        size = len(content)
    with kb.db.read() as conn:
        for reason, values in (("doi", dois), ("url", keys)):
            if not values:
                continue
            row = conn.execute(
                "SELECT m.id,m.title FROM material_keys k JOIN materials m ON m.id=k.material_id "
                "WHERE k.kind=? AND k.value IN (SELECT value FROM json_each(?)) "
                "ORDER BY m.created_at DESC,m.title COLLATE NOCASE,m.id LIMIT 1",
                (reason, json.dumps(list(values))),
            ).fetchone()
            if row is not None:
                return Duplicate(row["id"], row["title"], "doi" if reason == "doi" else "url")
        if digest is None:
            return None
        row = conn.execute(
            "SELECT id,title FROM materials WHERE json_valid(origin) AND json_extract(origin,'$.sha256')=? "
            "ORDER BY created_at DESC,title COLLATE NOCASE,id LIMIT 1", (digest,)
        ).fetchone()
        if row is not None:
            return Duplicate(row["id"], row["title"], "content")
        if size is None:
            return None
        legacy = conn.execute(
            "SELECT id,title,rel_dir FROM materials WHERE json_valid(origin) "
            "AND json_extract(origin,'$.sha256') IS NULL "
            "AND json_extract(origin,'$.type') IN ('file','url') "
            "AND kind NOT IN ('recording','audio','video','video_link') "
            "ORDER BY created_at DESC,title COLLATE NOCASE,id"
        ).fetchall()
    for document in legacy:
        record = _LegacyDocument(*document)
        if _original_matches(kb, record, digest, size):
            return Duplicate(record.id, record.title, "content")
    return None
