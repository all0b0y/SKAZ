"""One admission counter per answer, shared across the library tools."""
from __future__ import annotations

import threading
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .tools import ToolContext

LIBRARY_READS = frozenset({
    "skaz_search", "skaz_grep", "skaz_neighbors", "skaz_wiki_index", "skaz_read_page",
    "skaz_list_materials", "skaz_list_folders", "skaz_read_material", "skaz_recent_speech",
    "skaz_get_fragment",
})
MAX_LIBRARY_READS = 100
READ_LIMIT_NOTE = (
    f"SKAZ library limit reached ({MAX_LIBRARY_READS} calls for this message). "
    "Do not retry. Finish with verified evidence and state any gaps. Non-library SKAZ tools still work: "
    "a requested test or deck is still made with skaz_study_make_test or skaz_study_make_deck."
)


class LibraryReads:
    """Normal runs live in memory. BB activations survive a backend restart in SQLite."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._counts: dict[str, int] = {}
        self.persistent: Callable[[ToolContext], Awaitable[int | None]] | None = None

    async def reserve(self, context: ToolContext) -> int | None:
        """Reserve before dispatch. Return the ordinal, 0 if full, None if access ended."""
        if self.persistent is not None:
            return await self.persistent(context)
        run_id = context.run_id
        with self._lock:
            count = self._counts.get(run_id, 0)
            if count >= MAX_LIBRARY_READS:
                return 0
            self._counts[run_id] = count + 1
            return count + 1

    def forget(self, run_id: str) -> None:
        with self._lock:
            self._counts.pop(run_id, None)
