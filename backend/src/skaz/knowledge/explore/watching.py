"""Watching topics: SKAZ looks for new papers by itself, while it is open.

The time is the same for all topics (``next_check``), so there is one message about all of them, and none
when nothing is new. The catalogues are asked first and cost nothing; a model reads only papers a topic has
not had.
A check is an ordinary search run, so one that the day's limit or Quit has cut goes on from its last step: the
next look takes it up again: ten minutes later, or after the start.
"""
from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any

from ...native_io import disk_call
from ..api.schemas_explore_common import KbContinue, KbExploreJob
from ..api.schemas_topics import KbReportTopic, KbTopicName, KbWatchReport, KbWatchReports
from ..errors import KnowledgeError
from ..ids import utc_now_ms
from . import EXPLORE_WATCH
from .service import ExploreFunnel
from .topics import TopicDesk
from .watch_store import MISSED, Outcome, ReportRow, WatchedTopic, WatchStore

logger = logging.getLogger(__name__)

#: How often the clock is looked at, and how long after the start for the first time.
TICK_S = 3600.0
FIRST_S = 90.0
#: A check that was cut short, by a busy catalogue mostly, is taken up again sooner.
AGAIN_S = 600.0
#: The catalogues list a paper days or weeks after it is out. What a topic has had already is not counted.
LATE = timedelta(days=30)


def _plural(count: int, one: str) -> str:
    return f"{count} {one}{'' if count == 1 else 's'}"


class Watcher:
    def __init__(
        self, desk: TopicDesk, *, clock: Callable[[], datetime] = lambda: datetime.now(UTC),
        sleep: Callable[[float], Awaitable[Any]] = asyncio.sleep,
    ) -> None:
        self.desk = desk
        self.funnel: ExploreFunnel = desk.funnel
        self.store = WatchStore(desk.kb.db)
        self._clock = clock
        self._sleep = sleep
        self._timer: asyncio.Task[None] | None = None
        self._held = False

    # -- the timer -------------------------------------------------------------------------------------

    def on_start(self) -> None:
        if self._timer is None or self._timer.done():
            self._timer = asyncio.get_running_loop().create_task(self._loop(), name="explore-watching")

    async def aclose(self) -> None:
        """Quit: a check at work is paused by the funnel and goes on after the next start."""
        timer, self._timer = self._timer, None
        if timer is not None:
            timer.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await timer

    async def _loop(self) -> None:
        await self._sleep(FIRST_S)
        while True:
            try:
                await self.check()
            except Exception as error:
                logger.error("Watching topics failed: %s", type(error).__name__)
            await self._sleep(AGAIN_S if self._held else TICK_S)

    # -- one look --------------------------------------------------------------------------------------

    async def check(self) -> ReportRow | None:
        """Every topic whose time has come, then one message about all of them."""
        if self.desk.kb.view().state == "not_configured" or self.funnel.science is None:
            return None
        self._held = False
        due = await disk_call(self.store.due, self._clock())
        outcome = Outcome()
        if due and await self.funnel.science_enabled():
            await disk_call(self.store.forget_quiet, self._clock())
            for topic in due:
                if await disk_call(self.store.missed, topic.id) >= MISSED:
                    outcome.asleep.append(topic)
                elif not await self._look(topic, outcome):
                    break
        told = await disk_call(self.store.report, outcome)
        if told is not None:
            await disk_call(self._notify, told)
        return told

    async def _look(self, topic: WatchedTopic, outcome: Outcome) -> bool:
        """Return False only when the catalogues must wait for all topics."""
        try:
            run_id = await disk_call(self.store.unfinished, topic.id)
            if run_id is None:
                run_id = await self._begin(topic)
            else:
                await self._go_on(run_id)
            if run_id is None:  # its first search has not chosen the words yet
                await disk_call(self.store.looked, topic.id, utc_now_ms())
                return True
            job, brought = await self._ended(run_id)
        except KnowledgeError as error:
            logger.warning("Topic %s was not looked for new papers: %s", topic.id, type(error).__name__)
            self._held = True
            return True
        if job is not None and job.state == "paused":
            # Leave watched_at and the checkpoint intact. A failed comparison belongs to this topic.
            self._held = True
            return not (job.stop_reason in ("science_consent_required", "openalex_daily_limit")
                        or (job.stop_reason == "provider_unavailable" and job.stage == "collect"))
        if job is not None:
            await disk_call(self.store.looked, topic.id, job.created_at.isoformat())
            if job.state == "done" and not brought:
                outcome.quiet.append(topic)
        return True

    async def _begin(self, topic: WatchedTopic) -> str | None:
        wanted = await disk_call(self.store.wanted, topic)
        if wanted is None:
            return None
        return await self.funnel.watch(topic.id, title=topic.title, query=wanted.query, rounds=wanted.rounds,
                                       notes=wanted.notes, since=(topic.watched_at - LATE).date())

    async def _go_on(self, run_id: str) -> None:
        job = await disk_call(self.funnel.job_store.get, run_id)
        if job is None or job.state != "paused":
            return
        if job.checkpoint is None or (job.retry_at is not None and job.retry_at > self._clock()):
            return
        await self.funnel.resume(run_id, KbContinue(
            checkpoint_id=job.checkpoint.id, revision=job.checkpoint.revision))

    async def _ended(self, run_id: str) -> tuple[KbExploreJob | None, int]:
        await self.funnel.settled(run_id)
        run = await disk_call(self.funnel.store.run, run_id)
        brought = int(run.request.get("brought") or 0) if run is not None else 0
        return await disk_call(self.funnel.job_store.get, run_id), brought

    # -- the message -----------------------------------------------------------------------------------

    def _notify(self, report: ReportRow) -> None:
        topics, asleep = report.body["topics"], report.body["asleep"]
        title = f"New papers in {_plural(len(topics), 'topic')}" if topics \
            else f"Stopped watching {_plural(len(asleep), 'topic')}"
        lines = [" · ".join(f"{one['title']}: {len(one['work_ids'])}" for one in topics)] if topics else []
        if asleep:
            names = ", ".join(f"«{topic['title']}»" for topic in asleep)
            lines.append(f"Not watched any more, the last {MISSED} portions were left unopened: {names}")
        self.desk.kb.notify(EXPLORE_WATCH, title, body=". ".join(lines), payload={"report_id": report.id})

    async def show(self, chat_id: str) -> KbWatchReports:
        """For the window of the main agent: the reports of this conversation, and those not shown yet."""
        self.desk.funnel.ensure_ready()
        return KbWatchReports(items=await disk_call(self._shown, chat_id))

    def _shown(self, chat_id: str) -> list[KbWatchReport]:
        return [report_view(self.desk, row) for row in self.store.show(chat_id)]


def report_view(desk: TopicDesk, row: ReportRow) -> KbWatchReport:
    """Blocking. The papers as they stand now: one may be added, set aside or displaced since."""
    topics = []
    for topic in row.body["topics"]:
        try:
            there = {paper.work.id: paper for paper in desk.paper_views(topic["topic_id"])}
            live = desk.store.topic(topic["topic_id"])
        except KnowledgeError:
            continue  # the topic was deleted
        papers = [there[work_id] for work_id in topic["work_ids"] if work_id in there]
        topics.append(KbReportTopic(topic_id=live.id, title=live.title, papers=papers))
    return KbWatchReport(
        id=row.id, created_at=row.created_at, topics=topics,  # type: ignore[arg-type]
        quiet=[KbTopicName(**topic) for topic in row.body["quiet"]],
        asleep=[KbTopicName(**topic) for topic in row.body["asleep"]])
