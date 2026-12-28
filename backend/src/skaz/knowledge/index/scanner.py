"""Read the library files into index rows; detect external edits of SKAZ blocks.

Rules (FILESYSTEM-LIBRARY-SPEC 2, 7, 9, 12, 16, 20, 22, 26–28):

* Only objects with our markers are read: folders with ``.skaz/folder.json``,
  materials with ``.skaz/material.json``, pages with ``skaz_id``/``kind``
  frontmatter. Anything else is neither shown nor touched.
* A damaged marker makes that one object unconnectable; it is skipped.
* An ``OSError`` on the library itself (root, ``Materials/``, ``Wiki/``)
  aborts the scan (``LibraryUnavailable``): an incomplete walk must never
  shrink the index.
* One entry that can't be read (a folder, a material, a page — e.g. an iCloud
  placeholder still downloading, ``EDEADLK``) is left out and listed in
  ``ScanResult.unreadable``; the index keeps what it had under that path, and
  the rest of the library stays usable (QA E9).
* Names on disk win (Finder renames/moves are accepted); ids come from markers.
* The same id in several places: the previously indexed path wins; without
  one, a single candidate is used and several candidates are all skipped.
* A SKAZ block whose text no longer matches its ``hash`` was edited outside:
  an agent block becomes ``user_edited``. Only the marker line is rewritten.
"""
from __future__ import annotations

import hashlib
import os
from collections import defaultdict
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import TypeVar

from ..errors import LibraryUnavailable, NotFound
from ..library.fsio import entry_kind
from ..library.layout import PAGE_FOLDERS
from ..library.library import FolderEntry, Library, MaterialFiles, material_stamp, source_stamp_is_recent
from ..markdown.page import Block, PageFormatError, PageMeta, UserParagraph, parse_page, render_page
from ..markdown.text import block_hash


@dataclass(frozen=True)
class ScannedMaterial:
    files: MaterialFiles
    rel_dir: str
    source_file: str


@dataclass(frozen=True)
class IndexedBlock:
    block_id: str
    ordinal: int
    section: str | None
    kind: str
    owner: str
    hash: str
    text: str
    marked: bool
    #: (material id, seg, exact quote or None)
    cites: tuple[tuple[str, int, str | None], ...] = ()
    retired: bool = False


@dataclass(frozen=True)
class ScannedPage:
    meta: PageMeta
    #: The file name without ``.md``: a Finder rename is accepted as the title.
    title: str
    rel_path: str
    file_sha256: str
    blocks: tuple[IndexedBlock, ...]
    edited_blocks: tuple[str, ...] = ()
    source: bytes = field(default=b"", repr=False, compare=False)


@dataclass
class ScanResult:
    folders: list[FolderEntry] = field(default_factory=list)
    folder_paths: dict[str, str] = field(default_factory=dict)
    materials: list[ScannedMaterial] = field(default_factory=list)
    pages: list[ScannedPage] = field(default_factory=list)
    skipped: list[str] = field(default_factory=list)
    #: Library-relative paths that could not be read; the index keeps its rows under them.
    unreadable: list[str] = field(default_factory=list)
    reused: set[str] = field(default_factory=set)
    incremental: bool = False
    #: Temporary source digests verified after the filesystem clock tick ended.
    settled_revisions: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class KnownPaths:
    """Paths of the previous index, used to resolve duplicate ids."""

    folders: Mapping[str, str] = field(default_factory=dict)
    materials: Mapping[str, str] = field(default_factory=dict)
    pages: Mapping[str, str] = field(default_factory=dict)
    # Previous directory -> (material id, folder id, source file, file pair identity, recent digest).
    cached: Mapping[str, tuple[str, str, str, str, str | None]] = field(default_factory=dict)


T = TypeVar("T")

#: Asked between objects of a long scan or index rebuild; ``True`` stops it (``ScanStopped``).
StopCheck = Callable[[], bool]


class ScanStopped(Exception):
    """A full scan or rebuild stopped because SKAZ is closing; nothing was replaced."""


def _check(stop: StopCheck | None) -> None:
    if stop is not None and stop():
        raise ScanStopped


def _pick(candidates: Mapping[str, Sequence[T]], known: Mapping[str, str],
          path_of: Callable[[T], str], skipped: list[str]) -> list[T]:
    chosen = []
    for object_id, items in candidates.items():
        if len(items) == 1:
            chosen.append(items[0])
            continue
        previous = [item for item in items if path_of(item) == known.get(object_id)]
        if len(previous) == 1:
            chosen.append(previous[0])
        else:
            skipped.extend(path_of(item) for item in items)
    return chosen


def read_page(library: Library, path: Path, *, mark_edits: bool = True) -> ScannedPage:
    """Parse one page; rewrite marker lines of externally edited blocks.

    Raises ``PageFormatError``/``UnicodeDecodeError`` for files that are not
    SKAZ pages, ``OSError`` for read failures.
    """
    data = path.read_bytes()
    document = parse_page(data.decode("utf-8"))
    edited = []
    for block in document.blocks():
        if not block.hash_matches():
            owner = "user_edited" if block.owner == "agent" else block.owner
            document = document.with_block(block.remarked(owner=owner))
            edited.append(block.id)
    if edited and mark_edits and library.rewrite_page(path, data, render_page(document)):
        data = path.read_bytes()
    blocks = []
    for ordinal, entry in enumerate(document.entries(), start=1):
        item = entry.item
        if isinstance(item, Block):
            blocks.append(IndexedBlock(
                block_id=item.id, ordinal=ordinal, section=entry.section, kind=item.kind, owner=item.owner,
                hash=item.hash, text=item.body, marked=True,
                cites=tuple((cite.material_id, cite.seg, cite.quote) for cite in item.cites),
                retired=item.retired,
            ))
        else:
            assert isinstance(item, UserParagraph)
            blocks.append(IndexedBlock(
                block_id=item.id, ordinal=ordinal, section=entry.section, kind="user_note", owner="user",
                hash=block_hash(item.text), text=item.text, marked=False,
            ))
    title = path.name.removesuffix(".md")
    reader_title = document.meta.extra.get("skaz_reader_title")
    if document.meta.kind == "note" and title == document.meta.title and isinstance(reader_title, str):
        title = reader_title
    return ScannedPage(
        meta=document.meta, title=title, rel_path=library.relative(path),
        file_sha256=hashlib.sha256(data).hexdigest(), blocks=tuple(blocks), edited_blocks=tuple(edited),
        source=data,
    )


# True verifies every reused marker. A path set verifies previously unreadable materials and
# materials inside a previously unreadable folder. False leaves the normal stamp fast path.
ManifestVerification = bool | frozenset[str]


def scan_library(library: Library, known: KnownPaths | None = None, *,
                 stop: StopCheck | None = None, verify_manifests: ManifestVerification = False) -> ScanResult:
    result = ScanResult(incremental=known is not None)
    known = known or KnownPaths()
    try:
        _scan(library, known, result, stop, verify_manifests=verify_manifests)
    except OSError as error:
        where = error.filename or library.root
        raise LibraryUnavailable(
            f"SKAZ couldn't read the whole library ({where}). Nothing was removed from the list."
        ) from error
    return result


def _scan(library: Library, known: KnownPaths, result: ScanResult, stop: StopCheck | None, *,
          verify_manifests: ManifestVerification) -> None:
    if not library.materials_dir.is_dir() or not library.wiki_dir.is_dir():
        raise LibraryUnavailable(f"The library layout is incomplete: {library.root}")

    folders_by_id: dict[str, list[FolderEntry]] = defaultdict(list)
    entries, unreadable = library.read_folders()
    result.unreadable.extend(library.relative(path) for path in unreadable)
    for entry in entries:
        folders_by_id[entry.id].append(entry)
    result.folders = _pick(folders_by_id, known.folders, lambda e: library.relative(e.path), result.skipped)
    result.folder_paths = {entry.id: library.relative(entry.path) for entry in result.folders}

    materials_by_id: dict[str, list[ScannedMaterial]] = defaultdict(list)
    verify_paths = verify_manifests if isinstance(verify_manifests, frozenset) else frozenset()
    for folder in result.folders:
        verify_folder = verify_manifests is True or result.folder_paths[folder.id] in verify_paths
        try:
            names = sorted(os.listdir(folder.path))
        except OSError:
            result.unreadable.append(library.relative(folder.path))
            continue
        for name in names:
            _check(stop)
            directory = folder.path / name
            if name.startswith("."):
                continue
            try:
                if entry_kind(directory) != "dir":
                    continue
                if entry_kind(directory / ".skaz" / "material.json") != "file":
                    continue
                rel_dir = library.relative(directory)
                previous = known.cached.get(rel_dir)
                if previous is not None and previous[1] == folder.id:
                    mid, _, old_source, stamp, revision = previous
                    path = library.root / old_source
                    preferred = directory / f'{directory.name}.md'
                    reuse = ((preferred == path or not preferred.is_file()) and path.is_file()
                             and material_stamp(directory, path) == stamp)
                    if reuse and revision is not None:
                        # Capture this before reading: the clock can advance during a slow read.
                        settled = not source_stamp_is_recent(stamp)
                        try:
                            with path.open("rb") as stream:
                                reuse = hashlib.file_digest(stream, "sha256").hexdigest() == revision
                        except OSError:
                            # An unreadable original retains its ID and is checked again later.
                            result.unreadable.append(rel_dir)
                            result.reused.add(mid)
                            continue
                        if reuse and settled:
                            result.settled_revisions[mid] = revision
                    if reuse:
                        # A syncing marker can keep its file stamp and still fail a read.
                        # Verify the marker without reading the source Markdown.
                        if verify_folder or rel_dir in verify_paths:
                            try:
                                library.read_material_marker(directory)
                            except OSError:
                                # A syncing original still owns its cached ID; a duplicate
                                # that happens to be readable must not replace it.
                                result.unreadable.append(rel_dir)
                        result.reused.add(mid)
                        continue
                files = library.load_material(directory, folder.id)
            except (ValueError, NotFound, UnicodeDecodeError):
                result.skipped.append(library.relative(directory))
                continue
            except OSError:
                result.unreadable.append(library.relative(directory))
                continue
            materials_by_id[files.manifest.id].append(ScannedMaterial(
                files, rel_dir, library.relative(files.source_path),
            ))
    # A duplicate never displaces the still-readable indexed location.
    for mid in result.reused:
        result.skipped.extend(m.rel_dir for m in materials_by_id.pop(mid, ()))
    result.materials = _pick(materials_by_id, known.materials, lambda m: m.rel_dir, result.skipped)

    indexed_pages = set(known.pages.values())
    pages_by_id: dict[str, list[ScannedPage]] = defaultdict(list)
    for page_folder in PAGE_FOLDERS:
        directory = library.root / page_folder
        try:
            if entry_kind(directory) != "dir":
                continue
            names = sorted(os.listdir(directory))
        except OSError:
            result.unreadable.append(library.relative(directory))
            continue
        for name in names:
            _check(stop)
            path = directory / name
            if name.startswith(".") or not name.endswith(".md"):
                continue
            try:
                if entry_kind(path) != "file":
                    continue
                page = read_page(library, path)
            except (PageFormatError, UnicodeDecodeError):
                # Unknown Markdown belongs to the user. A formerly indexed page,
                # however, may be only partly synchronized. Do not prune its
                # history and links as if it had been explicitly deleted.
                relative = library.relative(path)
                if relative in indexed_pages:
                    result.unreadable.append(relative)
                continue
            except OSError:
                result.unreadable.append(library.relative(path))
                continue
            pages_by_id[page.meta.skaz_id].append(page)
    result.pages = _pick(pages_by_id, known.pages, lambda p: p.rel_path, result.skipped)
