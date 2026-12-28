"""The notification feed (API-B2 §1.1): long poll by ``seq``, read marks, resolving with actions.

Notifications are added from any thread (source scans, ingest jobs); every write
wakes the waiting long polls through the repository's change listeners, so an idle
long poll never touches the database. A
resolve runs the kind's handler first and records the resolution only after it
succeeded; a navigation action (``open_material``) never resolves anything —
it only tells the UI where to go, so it is valid on resolved notifications too.
"""

from __future__ import annotations

import asyncio
import contextlib
import time
from collections.abc import Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING

from ...native_io import disk_call
from ..errors import KnowledgeError, NotFound
from ..ids import utc_now
from ..keyed_locks import KeyedLocks
from .actions import ActionSpec, NotificationActions

if TYPE_CHECKING:
    from ..service import KnowledgeService
    from ..store.records import NotificationRecord

#: Longest wait of one long-poll request, as ``/kb/agents/install/{id}``.
MAX_WAIT_S = 25.0
OPEN_MATERIAL = ActionSpec("open_material", "Open material")
#: Actions that only navigate; they never mark a notification resolved.
#: Buttons that only navigate: the client carries them out; resolving one changes nothing and keeps the notice
#: open. 0.4.0: B2 Open in Explore; B6 View check / Check novelty / Review source updates.
NAVIGATION_ACTIONS = frozenset(
    {OPEN_MATERIAL.id, "open_explore", "view_check", "check_novelty", "review_updates"}
)
ALREADY_RESOLVED = "This notification is already resolved."


class AlreadyResolved(KnowledgeError):
    status_code = 409

    def __init__(self) -> None:
        super().__init__(ALREADY_RESOLVED)


class UnknownAction(KnowledgeError):
    status_code = 422


@dataclass(frozen=True)
class Feed:
    items: list[NotificationRecord]
    cursor: int
    unread: int
    requires_action: int


async def _noop(
    _kb: KnowledgeService, _notification: NotificationRecord, _action: str, _text: str | None
) -> None:
    return None


def register_material_kinds(actions: NotificationActions, kinds: Sequence[str]) -> None:
    """Kinds raised by other areas that only need "Open material" (S1 ``excluded_instruction``,
    W1 ``blocked_output``): their texts and payloads stay as their areas wrote them."""
    for kind in kinds:
        actions.register(kind, lambda _record: (OPEN_MATERIAL,), _noop)


class NotificationFeed:
    def __init__(self, kb: KnowledgeService) -> None:
        self.kb = kb
        self._locks = KeyedLocks()

    @property
    def actions(self) -> NotificationActions:
        return self.kb.notification_actions

    def snapshot(self, *, include_dismissed: bool, after: int | None) -> Feed:
        repo = self.kb.notification_repo
        cursor = repo.cursor()
        items = (
            repo.list_all(include_dismissed=include_dismissed) if after is None else repo.changed_after(after)
        )
        unread, open_decisions = repo.counters()
        return Feed(items, cursor, unread, open_decisions)

    async def read(
        self, *, include_dismissed: bool = False, after: int | None = None, wait: float = 0.0
    ) -> Feed:
        """The whole feed; with ``after`` only what changed since, waiting up to ``wait`` s for a change."""
        if after is not None and wait > 0.0:
            await self._wait_for_change(after, time.monotonic() + min(wait, MAX_WAIT_S))
        return await disk_call(self.snapshot, include_dismissed=include_dismissed, after=after)

    async def _wait_for_change(self, after: int, deadline: float) -> None:
        repo = self.kb.notification_repo
        loop = asyncio.get_running_loop()
        changed = asyncio.Event()

        def wake() -> None:
            with contextlib.suppress(RuntimeError):  # the loop closed while a writer was finishing
                loop.call_soon_threadsafe(changed.set)

        unsubscribe = repo.subscribe(wake)
        try:
            while True:
                changed.clear()
                if await disk_call(repo.cursor) > after:
                    return
                remaining = deadline - time.monotonic()
                if remaining <= 0.0:
                    return
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(changed.wait(), remaining)
        finally:
            unsubscribe()

    def _record(self, notification_id: str) -> NotificationRecord:
        record = self.kb.notification_repo.get(notification_id)
        if record is None:
            raise NotFound("Notification not found.")
        return record

    async def resolve(self, notification_id: str, action: str, text: str | None) -> NotificationRecord:
        async with self._locks.hold(notification_id):
            record = await disk_call(self._record, notification_id)
            specs = {spec.id: spec for spec in self.actions.actions(record)}
            spec = specs.get(action)
            if spec is None:
                raise UnknownAction("This action isn't available for this notification.")
            if spec.id in NAVIGATION_ACTIONS:
                return record
            if record.resolved_at is not None:
                raise AlreadyResolved()
            clean = (text or "").strip() or None
            if spec.needs_text and clean is None:
                raise UnknownAction("This action needs a text.")
            handler = self.actions.handler(record.kind)
            if handler is None:  # registered kinds always have one; guard against a half registration
                raise UnknownAction("This action isn't available for this notification.")
            await handler(self.kb, record, spec.id, clean if spec.needs_text else None)
            resolved = await disk_call(self.kb.notification_repo.resolve, notification_id, spec.id)
            assert resolved is not None
            if resolved.resolution != spec.id:
                raise AlreadyResolved()
            return resolved

    def mark_read(self, up_to_seq: int) -> int:
        """Read every notification up to ``up_to_seq``; return how many became read."""
        repo = self.kb.notification_repo
        with repo.db.write() as connection:
            cursor = connection.execute(
                "UPDATE notifications SET read_at = ? WHERE read_at IS NULL AND seq <= ?",
                (utc_now(), up_to_seq),
            )
            return int(cursor.rowcount)

    def mark_one_read(self, notification_id: str) -> bool:
        return self.kb.notification_repo.mark_one_read(notification_id)
