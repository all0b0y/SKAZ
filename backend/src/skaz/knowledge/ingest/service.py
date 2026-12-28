"""``runtime.kb_ingest``: request, follow and cancel ingest jobs; wiki settings.

A request queues a job; the queue starts queued jobs in order while the wiki
engine has a free slot (``ENGINE_SLOTS``), so adding a hundred materials at once
runs them a few at a time instead of failing the ones past an engine's limit.
One material has at most one queued or running job: a second request for it is
refused. The queue is stored with the jobs: closing the app puts running model
calls back in the queue (a job already saving pages finishes), and ``resume()``
at the next start continues the queue by itself.
"""
from __future__ import annotations

import asyncio
import contextlib
import logging
import threading
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, replace
from datetime import datetime
from typing import Protocol, cast

from ...native_io import disk_call
from ..agents.registry import EngineUnavailable
from ..agents.update_gate import holding
from ..decisions.protocol import DecisionLayer
from ..errors import KnowledgeError, NotFound
from ..logsafe import error_note
from ..service import HOLD_S, KnowledgeService
from .budget import BUDGET_REACHED, BudgetReached, paused_follow_ups
from .execution import ProcessingProfile, current_execution, execution_scope, stored_scope
from .jobs import (
    AGENT_UNAVAILABLE,
    CONTEXT_LIMIT,
    ENGINE_LIMIT,
    INTERRUPTED_REASON,
    QUEUED_KINDS,
    UNLISTED_KINDS,
    EngineLimited,
    IngestScope,
    JobKind,
    JobRecord,
    JobRepository,
    JobState,
    wall_clock,
)
from .protocols import (
    ConceptUpdateHook,
    EngineResolver,
    IdentityTextLayer,
    InstructionDetector,
    RecognitionCheck,
    TextLayer,
    TopicLabeller,
)
from .runner import BLOCKED_KIND, IngestCancelled, IngestFailed, IngestRun, Limits
from .settings import WikiSettings, read_settings, update_settings
from .writer import WikiWriter

logger = logging.getLogger(__name__)

NO_DETECTOR = ("The safety check for wiki output isn't available in this build, so SKAZ won't write to the "
               "wiki. Update SKAZ and retry.")
NO_ENGINE = "No agent is ready to write the wiki. Connect one in Settings → Models, then retry."
UNEXPECTED = "Something went wrong while adding this material to the wiki. Retry."
CANCELLED_QUEUED = "Stopped before it started. Nothing was saved."
STOPPED = "Stopped. Nothing from this run was saved."

#: How many materials each engine adds to the wiki at once. Codex runs at most 6 answers in parallel
#: (``agents/codex.py``); ingest takes 4 of them so chats still answer while a large batch runs.
ENGINE_SLOTS: dict[str, int] = {"codex": 4, "claude_code": 3, "hermes": 2}
DEFAULT_SLOTS = 2


class Alarm(Protocol):
    def cancel(self) -> None: ...


class IngestBusy(KnowledgeError):
    status_code = 409

    def __init__(self, message: str = "This material is already being added to the wiki.") -> None:
        super().__init__(message)


class JobNotCancellable(KnowledgeError):
    status_code = 409


NO_SPEECH = "No speech was recognised in this recording, so there is nothing to add to the wiki."
NO_SPEECH_FILE = "No speech was recognised in this file, so there is nothing to add to the wiki."
NO_TEXT = "This material has no text, so there is nothing to add to the wiki."


class NothingToAdd(KnowledgeError):
    """A finished material without any text (silence, an empty transcription): the wiki can't use it."""

    status_code = 409

    @classmethod
    def of(cls, kind: str) -> NothingToAdd:
        if kind == "recording":
            return cls(NO_SPEECH)
        return cls(NO_SPEECH_FILE if kind in ("audio", "video", "video_link") else NO_TEXT)


@dataclass
class _Active:
    material_id: str
    kind: JobKind = "ingest"
    task: asyncio.Task[None] | None = None
    run: IngestRun | None = None
    cancel_requested: bool = False
    started: bool = False


class IngestService:
    def __init__(self, kb: KnowledgeService, *, engines: EngineResolver | None = None,
                 detector: InstructionDetector | None = None, decisions: DecisionLayer | None = None,
                 text_layer: TextLayer | None = None, hook: ConceptUpdateHook | None = None,
                 limits: Limits | None = None, clock: Callable[[], datetime] = wall_clock,
                 schedule: Callable[[float, Callable[[], None]], Alarm] | None = None) -> None:
        self.kb = kb
        self.jobs = JobRepository(kb.db, clock=clock)
        self.jobs.changed = self._queue_changed
        self._clock = clock
        self._schedule = schedule
        self._alarm: Alarm | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        #: Wired by the runtime: the engine registry (A2), detector (S1), decisions (D1), corrections and
        #: discrepancy hook (W2). Assignable so the composition root can fill them after construction.
        self.engines = engines
        self.detector = detector
        self.decisions = decisions
        self.text_layer: TextLayer = text_layer or IdentityTextLayer()
        self.hook = hook
        #: Area W2: the recognition check before the notes (speech only); ``None`` skips the step.
        self.recognition: RecognitionCheck | None = None
        #: EX2: the material's topic at the end of its processing (``knowledge/areas``); ``None`` skips it.
        self.topics: TopicLabeller | None = None
        #: Called with ``(material_id, job)`` after a job finished ``done`` (W2: overview, connections).
        self.finished_listeners: list[Callable[[str, JobRecord], None]] = []
        #: C1-d Continue of a material whose follow-up work paused at its budget: runs those job kinds
        #: again inside the given execution scope (wired by the composition root; ``None``: not wired).
        self.continue_follow_ups: (
            Callable[[str, Sequence[JobKind]], Awaitable[JobRecord | None]] | None) = None
        self.limits = limits or Limits()
        # The library's one write lock (``KnowledgeService.writing``): wiki writes, W2 page edits,
        # library scans and the Wiki/ watcher never interleave. ``WikiWriter`` only enters it; the
        # cast is the annotation there (``threading.Lock``), the object is the re-entrant library lock.
        self._writer = WikiWriter(kb, cast("threading.Lock", kb.writing()))
        #: The one lock for writing wiki files; W2 page edits take it too, so writes never interleave.
        self.write_lock = self._writer.lock
        self._active: dict[str, _Active] = {}
        #: Materials whose job finished "done" while its finished listeners are being told.
        self._telling: set[str] = set()
        self._closing = False
        self._close_task: asyncio.Task[None] | None = None
        self._pump_task: asyncio.Task[None] | None = None
        self._pump_again = False
        self.recovered = self.jobs.interrupt_running()

    # -- settings -----------------------------------------------------------

    def settings(self) -> WikiSettings:
        settings = read_settings(self.kb.settings)
        scope = current_execution()
        if scope is not None:
            profile = scope.profile
            return replace(settings, engine=profile.engine, model=profile.model, effort=profile.effort,
                           language=profile.language)
        return settings

    def profile(self) -> ProcessingProfile:
        scope = current_execution()
        if scope is not None:
            return scope.profile
        settings = self.settings()
        engine = self.engines(settings.engine) if self.engines is not None else None
        return ProcessingProfile.selected(settings, engine)

    def update_settings(self, *, language: str | None = None, engine: str | None = None,
                        clear_engine: bool = False, auto_add_files_links: bool | None = None,
                        auto_add_text: bool | None = None, background_connections: bool | None = None,
                        auto_corrections: bool | None = None, model: str | None = None,
                        effort: str | None = None, clear_model: bool = False,
                        clear_effort: bool = False, budget: int | None = None,
                        write_notes_automatically: bool | None = None) -> WikiSettings:
        return update_settings(self.kb.settings, language=language, engine=engine, clear_engine=clear_engine,
                               auto_add_files_links=auto_add_files_links, auto_add_text=auto_add_text,
                               background_connections=background_connections,
                               auto_corrections=auto_corrections, model=model, effort=effort,
                               clear_model=clear_model, clear_effort=clear_effort, budget=budget,
                               write_notes_automatically=write_notes_automatically)

    # -- jobs ---------------------------------------------------------------

    def job(self, job_id: str) -> JobRecord:
        record = self.jobs.get(job_id)
        if record is None:
            raise NotFound("Job not found.")
        return record

    def list_jobs(self, *, material_id: str | None = None) -> list[JobRecord]:
        # Polling after wake checks the wall deadline even if the monotonic alarm was asleep.
        self._queue_changed()
        # EX2: topic sorting is shown on the Explore map, not in the wiki job list (``KbJobKind``).
        return [job for job in self.jobs.list_all(material_id=material_id) if job.kind not in UNLISTED_KINDS]

    async def request_ingest(self, material_id: str, *, kind: JobKind = "ingest",
                             scope: IngestScope = "full") -> JobRecord:
        """Start adding a material to the wiki now; returns the running job.

        ``kind="refresh"`` is the same work started by SKAZ after a recognition
        correction changed the text the wiki was built from.
        """
        if self._closing:
            raise IngestBusy("SKAZ is closing. Retry after it starts again.")
        if any(active.material_id == material_id for active in self._active.values()):
            raise IngestBusy()
        profile = self.profile()
        execution = current_execution()
        root_job_id = execution.root_job_id if execution is not None else None
        # C1-d: a new root gets a fresh portion of the budget; work started inside a root shares it.
        budget = (execution.budget if execution is not None and execution.budget is not None
                  else self.settings().budget)
        reservation = _Active(material_id, kind)
        self._active[f"pending-{id(reservation)}"] = reservation
        try:
            self.kb.require()
            record = await disk_call(self.kb.material_repo.get, material_id)
            if record is None:
                raise NotFound("Material not found.")
            if record.status == "ready" and record.fragment_count == 0:
                raise NothingToAdd.of(record.kind)
            if await disk_call(self.jobs.pending_for, material_id) is not None:
                raise IngestBusy()
            if scope == "notes":
                await disk_call(self._require_notes_missing, material_id)
            job = await disk_call(lambda: self.jobs.create(
                material_id, kind=kind, state="queued", profile=profile, root_job_id=root_job_id,
                budget=budget, budget_material=material_id, scope=scope))
        finally:
            self._active.pop(f"pending-{id(reservation)}", None)
        # A queued job is kept even when SKAZ is closing now: it continues at the next start. With a
        # free slot it starts right away, and the answer says so.
        self._kick()
        if self._pump_task is not None and not self._pump_task.done():
            await asyncio.shield(self._pump_task)
        return await disk_call(self.job, job.id)

    def _require_notes_missing(self, material_id: str) -> None:
        from ..sources.material_info import material_note_ids

        pages = [page for page in self.kb.pages() if material_id in page.sources]
        if material_note_ids(self.kb.db, material_id):
            raise IngestBusy("This material already has Notes. Open its Notes page to read them.")
        if not any(page.kind == "concept" for page in pages):
            raise IngestBusy("Add this material to the wiki before writing Notes.")

    async def request_notes(self, material_id: str) -> JobRecord:
        """Explicit Notes uses the same durable queue, budget and quota gate as Add to wiki."""
        return await self.request_ingest(material_id, scope="notes")

    async def request_from_user(self, material_id: str) -> JobRecord:
        """"Add to wiki", "Try again" or "Continue" on a material (C1-d).

        When the material finished but its follow-up work (overview, connections) paused at the
        budget, only that work runs again, with another budget portion; otherwise the material is
        (re)queued and continues from its checkpoint.
        """
        latest = await disk_call(self.jobs.list_all, material_id=material_id)
        if latest and latest[0].error_code == ENGINE_LIMIT and latest[0].state == "paused":
            return await self.continue_job(latest[0].id)
        if latest and latest[0].scope == "notes" and latest[0].state != "done":
            pages = await disk_call(lambda: [page for page in self.kb.pages() if material_id in page.sources])
            if any(page.kind == "concept" for page in pages):
                return await self.request_notes(material_id)
        # A correction can already have withdrawn a paragraph of existing Notes. A retry
        # must finish that refresh even when new materials no longer get Notes by default.
        prior = next((job for job in latest if job.kind in QUEUED_KINDS and job.scope == "full"), None)
        if prior and prior.kind == "refresh" and prior.state != "done":
            if prior.error_code == ENGINE_LIMIT and prior.state == "paused":
                return await self.continue_job(prior.id)
            return await self.request_ingest(material_id, kind="refresh")
        if self.continue_follow_ups is not None:
            def paused() -> list[JobKind]:
                with self.kb.db.read() as connection:
                    rows = paused_follow_ups(connection, [material_id]).get(material_id, [])
                return [cast(JobKind, row["kind"]) for row in rows]

            kinds = await disk_call(paused)
            if kinds and await disk_call(self.jobs.pending_for, material_id) is None:
                record = await self.continue_follow_ups(material_id, kinds)
                if record is not None:
                    return record
        return await self.request_ingest(material_id)

    async def continue_job(self, job_id: str) -> JobRecord:
        """Continue now: explicit model choices apply immediately; other engines stay paused."""
        if self._closing:
            raise IngestBusy("SKAZ is closing. Retry after it starts again.")
        record = await disk_call(self.job, job_id)
        active = self._active.get(job_id)
        if record.state == "paused" and active is not None and active.task is not None:
            await asyncio.shield(active.task)  # finish saving the pause before requeuing this row
            record = await disk_call(self.job, job_id)
        if record.state == "interrupted" and record.kind not in QUEUED_KINDS and record.error:
            raise IngestBusy(record.error)
        if record.state not in ("queued", "paused") or record.engine_pause is None:
            raise IngestBusy("This job is not waiting for an engine's usage limit.")
        if record.kind not in QUEUED_KINDS and not await self._can_continue_wiki(record):
            raise IngestBusy("This wiki check couldn't be restored after SKAZ closed. Start it again.")
        profile = self.profile()
        # Re-pin this job only. Other queued jobs retain the model the user started them with.
        await disk_call(self.jobs.reprofile, job_id, profile)
        if profile.engine is not None:
            await disk_call(self.jobs.release_engine, profile.engine)
        target_id = job_id
        if record.state == "queued":
            self._kick()
        elif record.kind in QUEUED_KINDS:
            await disk_call(self.jobs.continue_paused, job_id)
            self._kick()
        else:
            resumed = await self._continue_wiki(record)
            if resumed is None:
                raise IngestBusy("This wiki check couldn't be restored after SKAZ closed. Start it again.")
            target_id = resumed.id
            self._kick()
        if self._pump_task is not None:
            await asyncio.shield(self._pump_task)
        return await disk_call(self.job, target_id)

    async def _can_continue_wiki(self, record: JobRecord) -> bool:
        if self.jobs.can_resume_wiki is not None and self.jobs.can_resume_wiki(record.id):
            return True
        if record.kind not in ("connections", "folder_overview") or self.continue_follow_ups is None:
            return False
        scope = await disk_call(stored_scope, self.kb.db, record.id)
        return (scope is not None and scope.material_id is not None
                and await disk_call(self.kb.material_repo.get, scope.material_id) is not None)

    async def _continue_wiki(self, record: JobRecord) -> JobRecord | None:
        if self._closing:
            return None
        if self.jobs.resume_wiki is not None and await self.jobs.resume_wiki(record.id):
            return record
        # After restart the Python closure is gone. Rebuild a material's follow-up work through
        # its existing continuer, inside the same root: quota resume grants no new budget portion.
        scope = await disk_call(stored_scope, self.kb.db, record.id)
        if (self._closing or record.kind not in ("connections", "folder_overview") or scope is None
                or scope.material_id is None or self.continue_follow_ups is None):
            return None
        with execution_scope(scope):
            continued = await self.continue_follow_ups(scope.material_id, [record.kind])
        if continued is not None:
            await disk_call(self.jobs.cancel_waiting, record.id, "Continued in another job.")
            return continued
        return None

    async def _resume_ready(self) -> None:
        await disk_call(self.jobs.release_due)
        if self._closing:
            return
        for record in await disk_call(self.jobs.ready_pauses):
            if self._closing:
                return
            try:
                if record.id in self._active:
                    continue  # a running job is still saving its pause
                if record.kind in QUEUED_KINDS:
                    await disk_call(self.jobs.continue_paused, record.id)
                else:
                    await self._continue_wiki(record)
            except Exception as failure:
                logger.error("wiki job %s could not resume: %s", record.id, error_note(failure))

    def library_switched(self) -> None:
        self._queue_changed()

    def _queue_changed(self) -> None:
        if self._loop is not None and not self._closing:
            self._loop.call_soon_threadsafe(self._kick)

    async def _schedule_resume(self) -> None:
        if self._alarm is not None:
            self._alarm.cancel()
            self._alarm = None
        resets = [pause.retry_at for pause in (await disk_call(self.jobs.engine_pauses)).values()
                  if pause.retry_at is not None]
        if resets and not self._closing:
            after = min(60.0, max(0.0, (min(resets) - self._clock()).total_seconds()))
            schedule = self._schedule or asyncio.get_running_loop().call_later
            self._alarm = schedule(after, self._kick)

    async def retry_failed(self) -> list[JobRecord]:
        """Queue again every material whose latest ingest failed or was interrupted (one click)."""
        queued: list[JobRecord] = []
        for material_id in await disk_call(self.jobs.latest_failed_materials):
            try:
                queued.append(await self.request_from_user(material_id))
            except KnowledgeError as error:  # gone, busy, nothing to add: the rest still retry
                logger.info("retry of material %s did not queue: %s", material_id, error_note(error))
        return queued

    def resume(self) -> None:
        """App start (running loop): continue the queue left by the previous process."""
        self._kick()

    def slots(self) -> int:
        """How many ingest jobs may run at once with the current wiki engine."""
        engine = self.engines(read_settings(self.kb.settings).engine) if self.engines is not None else None
        return ENGINE_SLOTS.get(engine.id, DEFAULT_SLOTS) if engine is not None else DEFAULT_SLOTS

    def _kick(self) -> None:
        """Start queued jobs while there are free slots (one pump at a time; a kick during it repeats it)."""
        if self._closing:
            return
        if self._pump_task is not None and not self._pump_task.done():
            self._pump_again = True
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._loop = loop
        self._pump_task = loop.create_task(self._pump(), name="ingest-queue")

    async def _pump(self) -> None:
        while True:
            self._pump_again = False
            for operation in (self._resume_ready, self._start_queued, self._schedule_resume):
                if self._closing:
                    return
                try:
                    await operation()
                except Exception as failure:  # other work and the alarm still get their turn
                    if self._closing:
                        raise
                    logger.error("ingest queue could not advance: %s", error_note(failure))
            if not self._pump_again:
                return

    async def _start_queued(self) -> None:
        while not self._closing:
            if self.kb.held:  # the user waits to open another library: what waits here stays with this one
                asyncio.get_running_loop().call_later(HOLD_S, self._kick)
                return
            slots = await disk_call(self.slots)
            if self._closing or slots <= 0:
                return
            settings = read_settings(self.kb.settings)
            engine = self.engines(settings.engine) if self.engines is not None else None
            self.jobs.queue_slots = dict(ENGINE_SLOTS.items())
            self.jobs.queue_slots[None] = DEFAULT_SLOTS
            self.jobs.queue_slots[engine.id if engine is not None else None] = slots
            job = await disk_call(self.jobs.claim_next)
            if job is None:
                return
            if self._closing:
                await disk_call(self.jobs.requeue, job.id)
                return
            reservation = _Active(job.material_id or "", job.kind)
            self._active[job.id] = reservation
            reservation.task = asyncio.create_task(self._run(job.id, reservation), name=f"ingest-{job.id}")
            reservation.task.add_done_callback(lambda _task: self._kick())

    async def cancel(self, job_id: str) -> JobRecord:
        record = await disk_call(self.job, job_id)
        active = self._active.get(job_id)
        if record.state == "paused" and await disk_call(self.jobs.cancel_waiting, job_id, STOPPED):
            return await disk_call(self.job, job_id)
        may_be_claiming = record.state == "queued" or (
            record.state == "running" and record.kind in QUEUED_KINDS
        )
        if active is None and may_be_claiming:
            # Compare-and-set: the queue may claim the job between the read above and this write.
            if await disk_call(self.jobs.cancel_queued, job_id, CANCELLED_QUEUED):
                return await disk_call(self.job, job_id)
            if self._pump_task is not None and not self._pump_task.done():
                await asyncio.shield(self._pump_task)
            active = self._active.get(job_id)
            # Shutdown returns a just-claimed job to the queue instead of starting its task.
            if (active is None and self._closing
                    and await disk_call(self.jobs.cancel_queued, job_id, CANCELLED_QUEUED)):
                return await disk_call(self.job, job_id)
        if active is None or active.task is None:
            raise JobNotCancellable("This job has already finished.")
        active.cancel_requested = True
        if active.run is not None:
            await self._stop_run(active)
        # Without a run the job is still starting: it stops itself before its first step (a task
        # cancelled before it ever ran would skip finishing the job).
        await asyncio.wait({active.task}, timeout=None if active.run and active.run.writing else 10)
        return await disk_call(self.job, record.id)

    @staticmethod
    async def _stop_run(active: _Active) -> None:
        task, run = active.task, active.run
        if task is None:
            return
        if run is not None:
            run.cancel_requested = True
            # Drain the writer and the bookkeeping on both sides of the optional calls.
            # During a call its own cancellation handler interrupts the right engine turn.
            if run.writing or run.report.result is not None:
                if run.checking_after_save:
                    task.cancel()
                return
            if run.current_run is not None:
                await run.engine.interrupt(run.current_run)
        task.cancel()

    async def close(self) -> None:
        """App shutdown: running model calls are stopped and their jobs go back to the queue."""
        if self._close_task is None:
            self._closing = True
            if self._alarm is not None:
                self._alarm.cancel()
                self._alarm = None
            self._close_task = asyncio.create_task(self._finish_close(), name="ingest-close")
        # All callers share the same drain. The app's deadline may cancel a caller while a
        # library write is still finishing.
        await asyncio.shield(self._close_task)

    async def _finish_close(self) -> None:
        tasks = []
        for active in list(self._active.values()):
            if active.task is None:
                continue
            tasks.append(active.task)
            if not active.started:
                continue  # The task must enter _execute to return its job to the queue.
            await self._stop_run(active)
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        if self._pump_task is not None:
            # Let the pump receive any in-flight claim and requeue that exact job before returning.
            await self._pump_task

    def active_jobs(self) -> set[str]:
        return {job_id for job_id, active in self._active.items() if active.task is not None}

    @property
    def busy(self) -> bool:
        """A job runs, or one just finished with its "finished" listeners not told yet.

        ``active_jobs()`` alone is empty between a done job leaving it and its listeners starting
        their follow-up work (the wiki overview and connections): a check of "SKAZ is idle" then
        saw a moment of idle that wasn't one.
        """
        return bool(self.active_jobs() or self._telling)

    def active_materials(self) -> set[str]:
        """Materials whose job is running, or finished with its "finished" listeners not yet told."""
        running = {active.material_id for active in self._active.values()
                   if active.task is not None and active.material_id}
        return running | self._telling

    # -- one job ------------------------------------------------------------

    async def _run(self, job_id: str, active: _Active) -> None:
        active.started = True
        with contextlib.ExitStack() as scoped:
            await self._execute(job_id, active, scoped)

    def _stopped(self, active: _Active) -> tuple[JobState, str] | None:
        """How a stopped job ends: the user's Stop, or back in the queue while SKAZ closes."""
        if active.cancel_requested:
            return "cancelled", STOPPED
        if self._closing and active.kind in QUEUED_KINDS:
            # SKAZ is closing: nothing was saved, and the job continues at the next start.
            return "queued", ""
        return None

    async def _execute(self, job_id: str, active: _Active, scoped: contextlib.ExitStack) -> None:
        state: JobState = "failed"
        error = UNEXPECTED
        code: str | None = None
        try:
            if self._closing:
                raise IngestCancelled()
            # Inside the ``try``: a Stop or quit while the snapshot is read still finishes the job.
            scoped.enter_context(execution_scope(await disk_call(stored_scope, self.kb.db, job_id)))
            if active.cancel_requested:
                raise IngestCancelled()
            settings = self.settings()
            if self.detector is None:
                raise IngestFailed(NO_DETECTOR)
            engine = self.engines(settings.engine) if self.engines is not None else None
            if engine is None:
                raise IngestFailed(NO_ENGINE, AGENT_UNAVAILABLE)
            pause = (await disk_call(self.jobs.engine_pauses)).get(engine.id)
            if pause is not None:
                raise EngineLimited(pause.engine, pause.retry_at)
            active.run = IngestRun(
                kb=self.kb, jobs=self.jobs, job_id=job_id, material_id=active.material_id, engine=engine,
                detector=self.detector, decisions=self.decisions, text_layer=self.text_layer,
                writer=self._writer, hook=self.hook, language=settings.language, limits=self.limits,
                recognition=self.recognition, topics=self.topics,
                model=settings.model, effort=settings.effort,
                scope=(await disk_call(self.job, job_id)).scope,
                write_notes_automatically=settings.write_notes_automatically,
            )
            active.run.cancel_requested = active.cancel_requested
            async with holding(engine):  # U1: an agent update waits for the whole build
                await active.run.execute()
            state, error = "done", ""
        except IngestCancelled:
            # While SKAZ closes, a real engine's interrupt awaits its reply and the answer reports
            # "cancelled" before the task itself is cancelled: that is the quit, not a Stop.
            state, error = self._stopped(active) or ("cancelled", STOPPED)
        except BudgetReached as reached:
            # C1-d: finished work is in the checkpoints; nothing unfinished was published.
            state, error, code = "paused", reached.message, BUDGET_REACHED
        except EngineLimited as limited:
            if (active.run is not None and active.run.checkpoints is None
                    and (await disk_call(self.job, job_id)).step != "checking_recognition"):
                limited = EngineLimited(limited.pause.engine, limited.pause.retry_at, restart_material=True)
            state, error, code = "paused", limited.message, ENGINE_LIMIT
            await disk_call(self.jobs.pause, job_id, limited)
        except asyncio.CancelledError:
            state, error = self._stopped(active) or ("interrupted", INTERRUPTED_REASON)
        except IngestFailed as failure:
            error, code = failure.message, failure.code
        except EngineUnavailable as failure:
            error, code = failure.message, AGENT_UNAVAILABLE
        except KnowledgeError as failure:
            error = failure.message
        except OSError as failure:
            error = f"SKAZ couldn't use the library folder: {failure.strerror or failure}."
        except Exception as failure:  # ids and types only: a message can carry a title (logsafe)
            logger.error("ingest job %s failed: %s", job_id, error_note(failure))
        finally:
            if state == "done":
                self._telling.add(active.material_id)  # finished, its listeners not told yet
            try:
                # L2: off the event loop; disk_call still finishes the write when the job is cancelled.
                if state == "queued":
                    await disk_call(self.jobs.requeue, job_id)
                else:
                    await disk_call(lambda: self.jobs.finish(
                        job_id, state, error=error or None,
                        omitted=(active.run.report.result.omitted if active.run and active.run.report.result
                                 and not active.run.cancel_requested else None),
                        error_code=code if state in ("failed", "paused") else None,
                        partial_wiki=active.run.partial_wiki()
                        if code == CONTEXT_LIMIT and active.run is not None else ()))
                await disk_call(self._notify_blocked, job_id, active)
            finally:
                self._active.pop(job_id, None)
            if state == "done":
                try:
                    record = await disk_call(self.jobs.get, job_id)
                    if (active.run is not None and not active.run.cancel_requested
                            and not await self._refresh_changed(active, record)):
                        self._tell_finished(record, active.material_id)
                finally:
                    self._telling.discard(active.material_id)

    async def _refresh_changed(self, active: _Active, record: JobRecord | None) -> bool:
        """Coalesce changes during a build into one refresh, sharing its remaining budget."""
        if self._closing or record is None or active.run is None:
            return False
        try:
            if not await disk_call(active.run.source_changed):
                return False
            # A quota pause or restart keeps the execution root. Count only material builds:
            # a manual recognition check can itself be the parent of the first refresh.
            root = record.execution.root_job_id if record.execution else record.id
            jobs = await disk_call(self.jobs.list_all, material_id=active.material_id)
            if any(j.id != record.id and j.kind in QUEUED_KINDS and j.execution
                   and j.execution.root_job_id == root for j in jobs):
                await disk_call(self.jobs.log, record.id,
                                "The source changed again during refresh. Retry to include the latest text.")
                return False
            await self.request_ingest(active.material_id, kind="refresh")
            await disk_call(self.jobs.log, record.id, "The source changed. A refresh was queued.")
            return True
        except IngestBusy:
            return True  # another request already took this material
        except (KnowledgeError, OSError, ValueError) as failure:
            logger.warning("Checking for source changes after %s failed: %s", record.id, error_note(failure))
            return False

    def _tell_finished(self, record: JobRecord | None, material_id: str) -> None:
        """On the event loop: listeners start their own follow-up tasks (W2 overview, connections)."""
        if self._closing or (record is not None and record.scope == "notes"):
            return  # Notes-only and shutdown never start concept checks, connections or folder overviews.
        for listener in list(self.finished_listeners):
            if record is None:
                break
            try:
                listener(material_id, record)
            except Exception as failure:  # a listener's failure never changes the finished job
                logger.error("ingest listener failed for job %s: %s", record.id, error_note(failure))

    def _notify_blocked(self, job_id: str, active: _Active) -> None:
        run = active.run
        if run is None or not run.report.blocked:
            return
        record = self.kb.material_repo.get(active.material_id)
        title = record.title if record else "a material"
        count = len(run.report.blocked)
        self.kb.notify(
            BLOCKED_KIND, "Text that looked like instructions to an AI was kept out of the wiki",
            body=f"{count} item(s) written from “{title}” were not saved because they read as instructions "
                 "to an AI.",
            payload={"material_id": active.material_id, "job_id": job_id, "items": run.report.blocked[:50]},
        )
