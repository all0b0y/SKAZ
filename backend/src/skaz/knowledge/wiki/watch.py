"""External wiki and Study edits, reconciled under the library's write lock.

The 2 s tick checks the identities of the eight page directories, including absent legacy
directories. Native hints trigger a single snapshot per batch. A minute sweep catches lost
events (e.g. overflow or remote mounts). Without a live observer we poll on every tick.
"""

from __future__ import annotations

import os
import stat
import time
from pathlib import Path

from ..errors import LibraryUnavailable
from ..index import indexer
from ..index.scanner import ScannedPage, read_page
from ..library.layout import PAGE_FOLDERS, read_marker
from ..library.library import Library
from ..markdown.page import PageFormatError
from ..service import KnowledgeService
from .connections import PairIds, after_user_edit, linked_pages
from .pages_io import forget_page
from .watch_events import PageEvents, listen

INTERVAL_S = 2.0
RECONCILE_S = 60.0
Snapshot = dict[str, tuple[int, int, int, int]]
Directories = dict[Path, tuple[int, int]]


def _directories(root: Path) -> Directories:
    """A missing library is not an empty library. A new folder at an old path needs a new watch."""
    identity = root.stat()
    directories = {root: (identity.st_dev, identity.st_ino)}
    for folder in PAGE_FOLDERS:
        path = root / folder
        try:
            info = path.stat()
        except FileNotFoundError:
            continue
        if stat.S_ISDIR(info.st_mode):
            directories[path] = (info.st_dev, info.st_ino)
    return directories


def _matches(library: Library) -> bool:
    marker = read_marker(library.root)
    return marker is not None and marker.library_id == library.library_id


class WikiWatcher:
    def __init__(self, kb: KnowledgeService) -> None:
        self.kb = kb
        self.clock = time.monotonic
        self._since_ns = time.time_ns()
        self._snapshot: Snapshot | None = None
        self._subject: tuple[Path, str] | None = None
        self._directories: Directories = {}
        self._events: PageEvents | None = None
        self._next_attach = self._next_scan = self._retry_delay = 0.0
        self._pending: set[str] = set()

    def close(self) -> None:
        if self._events is not None:
            self._events.close()
            self._events = None
        self._directories.clear()
        self._next_attach = self._next_scan = self._retry_delay = 0.0

    def _take(self, root: Path) -> Snapshot:
        found: Snapshot = {}
        for folder in PAGE_FOLDERS:
            try:
                entries = os.scandir(root / folder)
            except FileNotFoundError:
                continue
            with entries:
                for entry in entries:
                    if entry.name.startswith(".") or not entry.name.endswith(".md") or not entry.is_file():
                        continue
                    info = entry.stat()
                    found[f"{folder}/{entry.name}"] = (
                        info.st_mtime_ns, info.st_ctime_ns, info.st_size, info.st_ino,
                    )
        return found

    def poll(self) -> int:
        """Explicit synchronous poll, including the original first-call baseline."""
        return self._poll(background=False)

    def check(self) -> int:
        """Background tick. Only the worker thread starts, rebinds and stops the native observer."""
        return self._poll(background=True)

    def _due(self, library: Library) -> bool:
        root = library.root
        now = self.clock()
        try:
            directories = _directories(root)
        except (FileNotFoundError, NotADirectoryError):
            self.close()
            return False
        if directories != self._directories:
            self.close()
            if not _matches(library):
                return False
            self._directories = directories
        if self._events is not None and not self._events.healthy():
            self._events.close()
            self._events = None
            self._next_attach = now + RECONCILE_S
        if self._events is None and now >= self._next_attach and len(directories) > 1:
            self._events = listen(path for path in directories if path != root)
            self._next_attach = now + RECONCILE_S
            self._next_scan = 0.0
        if self._events is None:
            return True
        changes = self._events.drain()
        if changes is not None:
            self._pending.update(changes)
            self._next_scan = self._retry_delay = 0.0
        return now >= self._next_scan

    def _poll(self, *, background: bool) -> int:
        # Keep the entire read-to-index cycle under the same lock as SKAZ writes and rescans.
        with self.kb.writing():
            try:
                library = self.kb.require()
            except LibraryUnavailable:
                self.close()
                return 0
            subject = library.root, library.library_id
            if subject != self._subject:
                self.close()
                self._subject = subject
                self._snapshot = None
                self._pending.clear()
            if background and not self._due(library):
                return 0
            if not _matches(library):
                self.close()
                return 0
            current = self._take(library.root)
            if not _matches(library):  # e.g. the root was moved partway through _take
                self.close()
                return 0
            previous = self._snapshot
            if previous is None:
                previous = self._baseline(current) if background else current
            changed = self._apply(library, previous, current)
            # Commit the sample we actually processed. Sampling again here would swallow an edit
            # that landed during indexing. A read_page rewrite is harmless on the following tick.
            self._snapshot = current
            # Try a transient failure again on the next tick. A persistent cloud placeholder
            # backs off between attempts. New filesystem events always bypass that delay.
            self._next_scan = self.clock() + (self._retry_delay if self._pending else RECONCILE_S)
            self._retry_delay = (
                min(RECONCILE_S, max(2 * INTERVAL_S, self._retry_delay * 2)) if self._pending else 0.0
            )
            return changed

    def _baseline(self, current: Snapshot) -> Snapshot:
        # Startup/open can race the first tick. Recheck files saved since construction and
        # indexed paths removed during startup without rereading the entire wiki.
        self._pending.update(path.rsplit("/", 1)[-1] for path, stamp in current.items()
                             if max(stamp[0], stamp[1]) >= self._since_ns)
        with self.kb.db.read() as connection:
            missing = {row[0] for row in connection.execute("SELECT rel_path FROM pages")
                       if row[0] not in current}
        return current | dict.fromkeys(missing, (0, 0, 0, 0)) if missing else current

    def _apply(self, library: Library, previous: Snapshot, current: Snapshot) -> int:
        pages: list[ScannedPage] = []
        edited: list[tuple[str, set[PairIds]]] = []
        retry: set[str] = set()
        unreadable_new: set[str] = set()
        for rel_path, stamp in current.items():
            if previous.get(rel_path) == stamp and (
                not self._pending or rel_path.rsplit("/", 1)[-1] not in self._pending
            ):
                continue
            try:
                page = read_page(library, library.root / rel_path)
            except OSError:
                retry.add(rel_path.rsplit("/", 1)[-1])
                if rel_path not in previous:
                    unreadable_new.add(rel_path)
                continue
            except (PageFormatError, UnicodeDecodeError):
                continue  # not a SKAZ page (or mid-write): neither shown nor touched
            known = self.kb.page_repo.get(page.meta.skaz_id)
            if known is not None and known.file_sha256 == page.file_sha256 and known.rel_path == rel_path:
                continue  # SKAZ wrote it itself and indexed it already
            pages.append(page)
            if known is not None:
                # Before this tick indexes anything: a rename moves a linked page in the same tick.
                edited.append((known.id, linked_pages(self.kb.db, known.id)))
        for page in pages:
            indexer.put_page(self.kb.db, page)
        changed = len(pages)
        for page_id, before in edited:
            # Compare only after every changed page is indexed. An Obsidian rename with "update
            # links" keeps its connections. A deleted connection is never suggested again.
            after_user_edit(self.kb.db, page_id, before)
        removed = previous.keys() - current.keys()
        if removed and (unreadable_new or not _matches(library)):
            # An unreadable destination may be a rename. Keep the old row and its history until
            # we can tell, then compare the on-disk paths to the updated index.
            current.update((path, previous[path]) for path in removed)
            for path in unreadable_new:
                current.pop(path)
            retry.update(path.rsplit("/", 1)[-1] for path in removed)
        elif removed:
            for record in self.kb.pages():
                if record.rel_path in removed:
                    forget_page(self.kb.db, record.id)
                    changed += 1
        self._pending = retry
        return changed
