"""Coalesced filesystem hints. Watchdog threads never touch the library, DB or event loop."""

from __future__ import annotations

import logging
import os
import threading
from collections.abc import Iterable
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from watchdog.observers.api import BaseObserver

logger = logging.getLogger(__name__)


class PageEvents:
    def __init__(self, observer: BaseObserver) -> None:
        self._observer = observer
        self._lock = threading.Lock()
        self._changed: set[str] | None = None

    def signal(self, src: str | bytes, dest: str | bytes) -> None:
        with self._lock:
            if self._changed is None:
                self._changed = set()
            # Always check the full snapshot. Names also catch equal-size saves with preserved
            # timestamps. Bound this extra information when a sync tool publishes a large batch.
            for path in (src, dest):
                name = os.path.basename(os.fsdecode(path))
                if name.endswith(".md") and len(self._changed) < 2048:
                    self._changed.add(name)

    def drain(self) -> set[str] | None:
        """Swap before sampling so an event during a scan triggers the following tick."""
        with self._lock:
            changes, self._changed = self._changed, None
            return changes

    def healthy(self) -> bool:
        emitters = self._observer.emitters
        return self._observer.is_alive() and bool(emitters) and all(t.is_alive() for t in emitters)

    def close(self) -> None:
        # stop also shuts down and joins any emitters already running after a partial startup.
        self._observer.stop()
        if self._observer.is_alive():
            self._observer.join()


def listen(directories: Iterable[Path]) -> PageEvents | None:
    """Use FSEvents, inotify or ReadDirectoryChangesW. Leave fallback scans to WikiWatcher."""
    source = None
    try:
        # Optional at runtime so partial packaged installations retain external editing.
        from watchdog.events import (
            DirDeletedEvent,
            DirModifiedEvent,
            FileClosedEvent,
            FileCreatedEvent,
            FileDeletedEvent,
            FileModifiedEvent,
            FileMovedEvent,
            FileSystemEvent,
            FileSystemEventHandler,
        )
        from watchdog.observers import Observer

        observer = Observer()
        if type(observer).__module__.split(".")[-1] not in {"fsevents", "inotify", "read_directory_changes"}:
            # watchdog's own polling would scan even more often. kqueue holds a FD per file.
            return None
        events = PageEvents(observer)
        source = events

        class Handler(FileSystemEventHandler):
            def on_any_event(self, event: FileSystemEvent) -> None:
                events.signal(event.src_path, event.dest_path)

        # inotify uses this filter to avoid subscribing to read-only opens and closes. A scan
        # must neither wake the observer for every file it reads nor trigger its own successor.
        writes: list[type[FileSystemEvent]] = [
            FileCreatedEvent, FileDeletedEvent, FileModifiedEvent, FileMovedEvent, FileClosedEvent,
            DirDeletedEvent, DirModifiedEvent,
        ]
        handler = Handler()
        for directory in directories:
            observer.schedule(handler, os.fspath(directory), recursive=False, event_filter=writes)
        observer.start()
        return events
    except Exception as error:
        if source is not None:
            source.close()
        logger.warning("Native wiki notifications unavailable (%s), using polling", type(error).__name__)
        return None
