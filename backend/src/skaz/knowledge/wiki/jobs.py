"""Wiki jobs (``recheck``, ``connections``, ``folder_overview``): rows of the shared ``jobs`` table.

Each active job is its own task; a quota pause retains its work for Continue.
A material's follow-ups can be reconstructed after restart by ingest. A job left running by
a previous process is marked interrupted at the next start (``JobRepository.
interrupt_running``); closing the app interrupts running jobs the same way.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from ...native_io import disk_call
from ..agents.registry import EngineUnavailable
from ..errors import KnowledgeError
from ..ingest.budget import BUDGET_REACHED, BudgetReached
from ..ingest.execution import (
    ProcessingProfile,
    current_execution,
    execution_scope,
    stored_scope,
)
from ..ingest.jobs import (
    AGENT_UNAVAILABLE,
    ENGINE_LIMIT,
    WIKI_INTERRUPTED_REASON,
    EngineLimited,
    JobKind,
    JobRecord,
    JobRepository,
    JobState,
    JobStep,
)
from ..logsafe import error_note
from .agent import WikiJobFailed

logger = logging.getLogger(__name__)
UNEXPECTED = "Something went wrong while working on the wiki. Retry."


@dataclass
class JobContext:
    jobs: JobRepository
    job_id: str

    async def step(self, step: JobStep) -> None:
        await disk_call(self.jobs.set_step, self.job_id, step)

    async def log(self, message: str) -> None:
        """A code-written line for the job journal (never source or model text)."""
        await disk_call(self.jobs.log, self.job_id, message)

    async def count(self, **values: int) -> None:
        await disk_call(self.jobs.update_counters, self.job_id, dict(values))


Work = Callable[[JobContext], Awaitable[None]]


class WikiJobs:
    def __init__(self, jobs: JobRepository, *,
                 profile: Callable[[], ProcessingProfile] | None = None) -> None:
        self.jobs = jobs
        self.profile = profile
        self._tasks: dict[str, tuple[JobKind, str | None, asyncio.Task[None]]] = {}
        self.reading_scans: set[str] = set()
        self._closing = False
        self._paused_work: dict[str, Work] = {}
        self._work_locks: dict[tuple[JobKind, str | None], asyncio.Lock] = {}
        self.jobs.resume_wiki = self.resume_paused
        self.jobs.can_resume_wiki = self.can_resume_paused

    def can_resume_paused(self, job_id: str) -> bool:
        return not self._closing and job_id in self._paused_work

    async def resume_paused(self, job_id: str) -> bool:
        work = self._paused_work.get(job_id)
        if work is None or self._closing:
            return False
        entry = self._tasks.get(job_id)
        if entry is not None:
            await asyncio.shield(entry[2])  # pause persistence may still be finishing
        if not await disk_call(self.jobs.continue_paused, job_id, state="running"):
            self._paused_work.pop(job_id, None)
            return False
        self._paused_work.pop(job_id, None)
        job = await disk_call(self.jobs.get, job_id)
        assert job is not None
        task = asyncio.create_task(self._run(job_id, work), name=f"wiki-{job.kind}-{job_id}")
        self._tasks[job_id] = (job.kind, job.target_id, task)
        return True

    def running(self, kind: JobKind | None = None, target: str | None = None) -> bool:
        return any(
            (kind is None or job_kind == kind) and (target is None or job_target == target)
            for job_kind, job_target, _task in self._tasks.values()
        )

    def running_job(self, kind: JobKind, target: str | None = None) -> str | None:
        """The id of a running job of ``kind`` (and ``target``), if any."""
        return next((job_id for job_id, (job_kind, job_target, _task) in self._tasks.items()
                     if job_kind == kind and (target is None or job_target == target)), None)

    @property
    def any_running(self) -> bool:
        return bool(self._tasks)

    async def start(self, kind: JobKind, target: str | None, step: JobStep, work: Work) -> JobRecord:
        if self._closing:
            raise WikiBusy("SKAZ is closing. Retry after it starts again.")
        parent = current_execution()
        profile = parent.profile if parent is not None else self.profile() if self.profile else None
        root_job_id = parent.root_job_id if parent is not None else None
        # C1-d: follow-up work of a material shares its root's budget; wiki-wide work has none.
        budget = parent.budget if parent is not None else None
        material = parent.material_id if parent is not None else None
        job = await disk_call(lambda: self.jobs.create(
            target, kind=kind, step=step, profile=profile, root_job_id=root_job_id,
            budget=budget, budget_material=material))
        if self._closing:
            # close() ran while the job row was being written: start nothing after it.
            await disk_call(self.jobs.finish, job.id, "interrupted", error=WIKI_INTERRUPTED_REASON)
            raise WikiBusy("SKAZ is closing. Retry after it starts again.")
        task = asyncio.create_task(self._run(job.id, work), name=f"wiki-{kind}-{job.id}")
        self._tasks[job.id] = (kind, target, task)
        return job

    async def _run(self, job_id: str, work: Work) -> None:
        with contextlib.ExitStack() as scoped:
            await self._execute(job_id, work, scoped)

    async def _execute(self, job_id: str, work: Work, scoped: contextlib.ExitStack) -> None:
        state: JobState = "failed"
        error: str | None = UNEXPECTED
        code: str | None = None
        try:
            # Inside the ``try``: a cancel while the snapshot is read still finishes the job.
            scoped.enter_context(execution_scope(await disk_call(stored_scope, self.jobs.db, job_id)))
            kind, target, _task = self._tasks[job_id]
            async with contextlib.AsyncExitStack() as work_scope:
                # Resume bypasses WikiService's start guards. Hold the same resource across the
                # whole work, including resumed and freshly started runs, never just registration.
                if kind in ("connections", "folder_overview"):
                    key = (kind, None if kind == "connections" else target)
                    lock = self._work_locks.setdefault(key, asyncio.Lock())
                    await work_scope.enter_async_context(lock)
                scope = current_execution()
                # Export is local; recognition chooses its own agent. AgentCaller gates the
                # actual engine at dispatch for those checks instead of inheriting the wiki gate.
                if (kind not in ("export", "corrections", "deck")
                        and scope is not None and scope.profile.engine):
                    pause = (await disk_call(self.jobs.engine_pauses)).get(scope.profile.engine)
                    if pause is not None:
                        raise EngineLimited(pause.engine, pause.retry_at)
                await work(JobContext(self.jobs, job_id))
            state, error = "done", None
        except asyncio.CancelledError:
            state, error = "interrupted", WIKI_INTERRUPTED_REASON
        except BudgetReached as reached:
            # C1-d: the material's budget is used up; Continue on the material runs this work again.
            state, error = ("paused" if reached.progressed else "failed"), reached.message
            code = BUDGET_REACHED if reached.progressed else None
        except EngineLimited as limited:
            state, error, code = "paused", limited.message, ENGINE_LIMIT
            self._paused_work[job_id] = work
            await disk_call(self.jobs.pause, job_id, limited)
        except WikiJobFailed as failure:
            error, code = failure.message, failure.code
        except EngineUnavailable as failure:
            error, code = failure.message, AGENT_UNAVAILABLE
        except KnowledgeError as failure:
            error = failure.message
        except OSError as failure:
            error = f"SKAZ couldn't use the library folder: {failure.strerror or failure}."
        except Exception as failure:  # ids and types only: a message can carry a title (logsafe)
            logger.error("wiki job %s failed: %s", job_id, error_note(failure))
        finally:
            try:
                # L2: off the event loop; disk_call still finishes the write when the job is cancelled.
                await disk_call(lambda: self.jobs.finish(
                    job_id, state, error=error, error_code=code if state in ("failed", "paused") else None))
            finally:
                self._tasks.pop(job_id, None)
                if state == "paused" and code == ENGINE_LIMIT and self.jobs.changed is not None:
                    self.jobs.changed()

    async def stop_scan(self, material_id: str, job_id: str) -> None:
        task = self._tasks.get(job_id)
        if task is None or task[:2] != ("corrections", material_id) or job_id not in self.reading_scans:
            raise WikiBusy("The scan is no longer running or the pages are being saved.")
        self.reading_scans.discard(job_id)
        task[2].cancel()
        await self.wait(job_id)

    async def wait(self, job_id: str) -> None:
        entry = self._tasks.get(job_id)
        if entry is not None:
            await asyncio.wait({entry[2]})

    async def idle(self, kind: JobKind) -> None:
        """Wait until the running jobs of ``kind`` have finished (however they end)."""
        tasks = [task for job_kind, _target, task in self._tasks.values() if job_kind == kind]
        if tasks:
            await asyncio.wait(tasks)

    async def close(self) -> None:
        self._closing = True
        self._paused_work.clear()
        tasks = [task for _kind, _target, task in self._tasks.values()]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)


class WikiBusy(KnowledgeError):
    status_code = 409
