"""``runtime.kb_wiki``: the wiki after ingest (area W2).

Recognition corrections, discrepancies, deletion with preview, rename/move,
page edits, external edits, connections and the graph, folder overviews and
the notification feed with actions. Every write to wiki files takes ingest's
write lock, so W1 and W2 never interleave writes to one page.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import sqlite3
import threading
import time
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

from ...native_io import disk_call
from ..agents.engine import AgentEngine
from ..agents.update_gate import holding
from ..corrections.check import NotSpeech, RecognitionChecker, RecognitionOff
from ..corrections.model import apply_to_text
from ..corrections.service import CorrectionChange, CorrectionService
from ..corrections.settings import RecognitionSettings, read_recognition, update_recognition
from ..corrections.store import CorrectionsLayer, CorrectionStore
from ..errors import KnowledgeError, NotFound
from ..ingest.execution import current_execution
from ..ingest.jobs import JobKind, JobRecord
from ..ingest.runner import SPEECH_KINDS
from ..ingest.service import IngestService
from ..ingest.writer import WikiWriter
from ..library.layout import STUDY_KINDS
from ..logsafe import error_note
from ..markdown.page import PageDocument
from ..notifications.feed import NotificationFeed, register_material_kinds
from ..service import KnowledgeService, MaterialDetail, PageView
from ..store.wiki_history import manual_change
from . import history, recovery, review
from .agent import AgentCaller, WikiJobFailed
from .connections import Connections, after_user_edit, linked_pages
from .context import NO_DETECTOR, WikiContext
from .delete import (
    DeletePlan,
    MaterialBusy,
    StillRecording,
    append_log,
    append_page_log,
    execute_delete,
    plan_delete,
)
from .discrepancy import KIND as DISCREPANCY_KIND
from .discrepancy import Discrepancies
from .edit import add_note, delete_note, update_block
from .export import ExportRefused, ExportTarget, check_target, export_library
from .gone import KIND as GONE_KIND
from .gone import GoneMaterials
from .graph import Graph, GraphIndex
from .jobs import JobContext, WikiBusy, WikiJobs
from .links import LinkResolver, LinkView, block_link_targets
from .merge import merge
from .move import move_material, retry_links
from .note_drafts import DraftJobs, KbSaveNote, publish
from .overview import FolderOverviews
from .page_ops import PageDeletePlan, execute_page_delete, plan_page_delete, rename_page
from .pages_io import PageChanging, page_path, reindex, rewrite
from .quality import count_deleted
from .recheck import Recheck
from .retract import retract_unquoted
from .watch import INTERVAL_S, WikiWatcher

logger = logging.getLogger(__name__)
NO_ENGINE = "No agent is ready to write the wiki. Connect one in Settings → Models, then retry."
NEEDS_AGENT = "Finding connections needs a connected agent."
SET_UP_AGENT = "Set one up in Settings → Accounts & keys."
NO_CONCEPTS = "The wiki has no concept pages yet. Add materials to the wiki first."
NEEDS_CHECK_AGENT = "Checking recognition needs a connected agent."
EXPORT_DONE = "export_done"
EXPORT_FAILED = "export_failed"
#: How long the pre-flight agent check of a user-started job may take.
AGENT_CHECK_S = 30.0
#: Background "Find connections": only after this long without wiki work, and only when the wiki changed.
IDLE_AFTER_S = 300.0
#: How often a waiting folder overview looks whether the folder's imports have finished.
OVERVIEW_POLL_S = 1.0


class AgentNotReady(KnowledgeError):
    """User-started agent work refused up front: the wiki agent can't run now."""

    status_code = 409


@dataclass(frozen=True)
class PageRefView:
    id: str
    kind: str
    title: str


@dataclass(frozen=True)
class PageDetail:
    view: PageView
    related: list[PageRefView]
    mentioned_in: list[PageRefView]
    folder_names: list[str]
    updated_at: str | None
    #: Non-citation wikilinks per block id, resolved to a page or a material (QA C1/C2).
    links: dict[str, list[LinkView]] = field(default_factory=dict)


def _profile_key(caller: AgentCaller) -> dict[str, str | None]:
    """Who answers a connection check: the job's pinned wiki profile, else the caller's own choice."""
    scope = current_execution()
    if scope is not None and scope.profile.engine == caller.engine.id:
        profile = scope.profile
        return {"engine": profile.engine, "model": profile.model, "effort": profile.effort}
    return {"engine": caller.engine.id, "model": caller.model, "effort": caller.effort}


def _log_failure(task: asyncio.Task[None]) -> None:
    error = None if task.cancelled() else task.exception()
    if error is not None:
        logger.error("wiki work after ingest failed: %s", error_note(error))


class WikiService:
    def __init__(self, kb: KnowledgeService, ingest: IngestService) -> None:
        self.kb = kb
        self.ingest = ingest
        self.store = CorrectionStore(kb)
        self.note_drafts = DraftJobs(ingest)
        self.corrections = CorrectionService(kb, self.store)
        self.corrections.on_text_changed = self._text_changed
        self.graph = GraphIndex(kb.db)
        self.ctx = WikiContext(
            kb,
            self.store,
            self.graph,
            ingest.write_lock,
            decisions=lambda: ingest.decisions,
            detector=lambda: ingest.detector,
            settings=ingest.settings,
        )
        self.discrepancies = Discrepancies(self.ctx)
        self.connections = Connections(self.ctx)
        self.overviews = FolderOverviews(self.ctx)
        self.rechecks = Recheck(self.ctx)
        self.jobs = WikiJobs(ingest.jobs, profile=ingest.profile)
        self.feed = NotificationFeed(kb)
        self.watcher = WikiWatcher(kb)
        #: The user deleted this page (N4-8: a deck or test's mistake history goes along).
        self.page_deleted: list[Callable[[str], None]] = []
        self.recognition = RecognitionChecker(
            kb,
            self.store,
            decisions=lambda: ingest.decisions,
            detector=lambda: ingest.detector,
            auto=lambda: ingest.settings().auto_corrections,
            choice=self.recognition_settings,
            engine_for=self._recognition_engine,
        )
        self.idle_after_s = IDLE_AFTER_S
        self.clock = time.monotonic
        self._last_activity = self.clock()
        self._background_signature: str | None = None
        self._loop_task: asyncio.Task[None] | None = None
        self._post_tasks: set[asyncio.Task[None]] = set()
        #: Folders whose overview waits for the rest of a batch import (one waiter each).
        self._overview_waiting: set[str] = set()
        #: Post-ingest follow-ups that haven't looked up their material's folder yet.
        self._post_starting = 0
        self.overview_poll_s = OVERVIEW_POLL_S
        self._connections_start = asyncio.Lock()
        self._writer = WikiWriter(kb, ingest.write_lock)
        self.gone = GoneMaterials(kb, self.graph, language=lambda: ingest.settings().language,
                                  after_cleanup=self._after_cleanup)

    # -- wiring -------------------------------------------------------------

    def connect(self) -> None:
        """Fill the ingest seams and register the notification kinds (``wiring.wire_wiki``)."""
        recovery.expire(self.kb)
        self.ingest.text_layer = CorrectionsLayer(self.store)
        self.ingest.recognition = self.recognition
        self.ingest.hook = self
        self.ingest.finished_listeners.append(self._after_ingest)
        actions = self.kb.notification_actions
        actions.register(DISCREPANCY_KIND, self.discrepancies.actions, self.discrepancies.resolve)
        actions.register(
            "doubtful_corrections",
            self.corrections.notification_actions,
            self.corrections.resolve_notification,
        )
        register_material_kinds(actions, ("excluded_instruction", "blocked_output"))
        actions.register(GONE_KIND, self.gone.actions, self.gone.resolve)
        self.kb.after_scan.append(self._after_scan)

    def _after_scan(self) -> None:
        retry_links(self.kb)
        if self.kb.wiki_index_stale:  # decks and tests just left the wiki (N4-7): the index forgets them
            self.kb.wiki_index_stale = False
            self._refresh_index()
        try:
            self.store.rebuild_index()
            self.graph.refresh()
        except Exception as error:  # the scan itself succeeded; these indexes are rebuilt on the next one
            logger.error("rebuilding the corrections index or graph after a scan failed: %s",
                         error_note(error))
        try:  # a material folder removed outside SKAZ: say so, offer the delete cleanup (QA C21)
            self.gone.notify(self.kb.vanished)
            for record in self.kb.vanished:
                self._retire_notices(record.id)
        except Exception as error:
            logger.error("telling about materials removed outside SKAZ failed: %s", error_note(error))

    def _retire_notices(self, material_id: str) -> None:
        """Notices about a material that left the library are dismissed: their actions (Review,
        Open material) would lead nowhere (QA C19)."""
        for item in self.kb.notifications():
            if item.payload.get("material_id") == material_id and not item.dismissed_at:
                self.kb.dismiss_notification(item.id)

    def _after_cleanup(self) -> None:
        self.graph.refresh()
        self._refresh_index()
        self._touch()

    # -- engines ------------------------------------------------------------

    def _engine(self) -> AgentEngine:
        if self.ingest.detector is None:
            raise WikiJobFailed(NO_DETECTOR)
        resolve = self.ingest.engines
        engine = resolve(self.ingest.settings().engine) if resolve is not None else None
        if engine is None:
            raise WikiJobFailed(NO_ENGINE)
        return engine

    def _recognition_engine(self, choice: RecognitionSettings) -> AgentEngine | None:
        """The agent of the recognition check: its own choice, or the wiki's (never a substitute)."""
        resolve = self.ingest.engines
        if resolve is None or choice.off:
            return None
        return resolve(choice.own_agent or self.ingest.settings().engine)

    def recognition_settings(self) -> RecognitionSettings:
        return read_recognition(self.kb.settings)

    def update_recognition(
        self, *, engine: str, model: str | None, effort: str | None
    ) -> RecognitionSettings:
        return update_recognition(self.kb.settings, engine=engine, model=model, effort=effort)

    def _caller(self, prefix: str) -> AgentCaller:
        return AgentCaller(self._engine(), f"{prefix}-{uuid4().hex[:8]}")

    def _touch(self) -> None:
        self._last_activity = self.clock()

    @property
    def busy(self) -> bool:
        """Wiki jobs or the work started around a new source are still running."""
        return self.jobs.any_running or bool(self._post_tasks)

    # -- ingest seams ---------------------------------------------------------

    async def on_concepts_updated(self, updates: Mapping[str, Sequence[str]]) -> None:
        """W1 ``ConceptUpdateHook``: compare the new statements with other sources, pages in batches."""
        self._touch()

        async def log(_message: str) -> None:
            # The message names pages and materials: the log gets the page count only.
            logger.info("discrepancy check on %d page(s): one step logged", len(updates))

        await self.discrepancies.check_pages(
            [(page_id, list(block_ids)) for page_id, block_ids in updates.items()], self._caller("disc"), log)

    def _after_ingest(self, material_id: str, _job: JobRecord) -> None:
        self._touch()
        self._post_starting += 1  # until its folder is known: a waiting overview waits for it too
        task = asyncio.get_running_loop().create_task(self._post_ingest(material_id))
        self._post_tasks.add(task)
        task.add_done_callback(self._post_tasks.discard)
        task.add_done_callback(_log_failure)

    async def _post_ingest(self, material_id: str) -> None:
        """Around the new source: its folder's overview and connections of its concept pages (decision 5)."""
        try:
            record = await disk_call(self.kb.material_repo.get, material_id)
            if record is None:
                return
            pages = [
                page.id
                for page in await disk_call(lambda: self.kb.pages(kind="concept"))
                if material_id in page.sources
            ]
            self._overview_after_batch(record.folder_id)
        finally:
            self._post_starting -= 1
        if pages:
            await self._connections_when_free(pages)

    def _overview_after_batch(self, folder_id: str) -> None:
        """One overview of the folder once the materials still being added to it are finished.

        A batch import used to write the overview after every material (and skip a material that
        finished while one was being written); now the first finished material waits for the rest of
        the folder's queue — however those jobs end — and one overview covers them all.
        """
        if folder_id in self._overview_waiting:
            return  # the waiting overview will include this material too
        self._overview_waiting.add(folder_id)
        task = asyncio.get_running_loop().create_task(self._overview_when_settled(folder_id))
        self._post_tasks.add(task)
        task.add_done_callback(self._post_tasks.discard)
        task.add_done_callback(_log_failure)

    async def _overview_when_settled(self, folder_id: str) -> None:
        try:
            while True:
                pending = await disk_call(self._ingest_pending_in, folder_id)
                # Read after the await: a material finishing meanwhile has counted itself in by now.
                writing = self.jobs.running("folder_overview", folder_id)
                if not (pending or writing or self._post_starting > 0):
                    break
                await asyncio.sleep(self.overview_poll_s)
        finally:
            self._overview_waiting.discard(folder_id)
        with contextlib.suppress(KnowledgeError):
            await self.write_overview(folder_id)

    def _ingest_pending_in(self, folder_id: str) -> bool:
        """A material of the folder is queued, running, or just finished with its follow-ups not yet told."""
        if self.ingest.jobs.pending_in_folder(folder_id):
            return True
        return any(record is not None and record.folder_id == folder_id
                   for record in map(self.kb.material_repo.get, self.ingest.active_materials()))

    async def _connections_when_free(self, pages: Sequence[str]) -> None:
        """Connections of a new source's pages: after a connection run already going, never skipped (C1-a).

        The run keeps this source's own wiki profile (the caller's execution scope).
        """
        await self._when_free("connections", None, lambda: self.find_connections(pages))

    async def _when_free(self, kind: JobKind, target: str | None,
                         start: Callable[[], Awaitable[JobRecord]]) -> None:
        while True:
            try:
                await start()
                return
            except WikiBusy:
                if not self.jobs.running(kind, target):
                    return  # SKAZ is closing; the work is found again on the next run it is in
                await self.jobs.idle(kind)
            except KnowledgeError:
                return

    async def start_when_free(self, kind: JobKind, target: str | None,
                              start: Callable[[], Awaitable[JobRecord]]) -> JobRecord:
        """Start a job now or, while one of this kind (and target) runs, right after it in the
        background (C1-d Continue of paused follow-ups). Returns the started job, or the running one
        this work follows. The background start keeps the caller's execution scope."""
        try:
            return await start()
        except WikiBusy:
            running = self.jobs.running_job(kind, target)
            if running is None:
                raise  # SKAZ is closing
            task = asyncio.get_running_loop().create_task(self._when_free(kind, target, start))
            self._post_tasks.add(task)
            task.add_done_callback(self._post_tasks.discard)
            task.add_done_callback(_log_failure)
            return await disk_call(self.ingest.job, running)

    # -- jobs -----------------------------------------------------------------

    async def _require_ready_agent(self, needs: str, engine: AgentEngine | None = None) -> None:
        """Refuse before any job exists when the wiki agent (or ``engine``) can't run (QA A13).

        Without this a job was created and finished at once with nothing done, while the
        user was told it had started.
        """
        if engine is None:
            try:
                engine = self._engine()
            except WikiJobFailed as failure:
                raise AgentNotReady(f"{needs} {SET_UP_AGENT}") from failure
        try:
            async with asyncio.timeout(AGENT_CHECK_S):
                status = await engine.status()
        except Exception as error:  # a failing or slow check is "not ready", said plainly
            raise AgentNotReady(f"{needs} SKAZ couldn't check the agent. Try again.") from error
        if not status.ready:
            reason = f" {status.reason}" if status.reason else ""
            raise AgentNotReady(f"{needs}{reason} {SET_UP_AGENT}")

    async def find_connections_now(self) -> JobRecord:
        """The user's "Find connections now": refused honestly when it can't do anything."""
        await self._require_ready_agent(NEEDS_AGENT)
        if not await disk_call(lambda: self.kb.pages(kind="concept")):
            raise KnowledgeError(NO_CONCEPTS)
        return await self.find_connections()

    async def find_connections(self, page_ids: Sequence[str] | None = None) -> JobRecord:
        """``connections`` job: disagreements and connections, around ``page_ids`` or the whole wiki.

        Connections are checked in batches and only for pairs whose exact input wasn't checked
        before (C1-a, ``Connections.find``); pages a failed run left pending are continued.
        """
        async with self._connections_start:  # the check and the start are one step for concurrent callers
            if self.jobs.running("connections"):
                raise WikiBusy("SKAZ is already looking for connections.")
            self._touch()
            scope = list(page_ids) if page_ids is not None else None

            async def work(job: JobContext) -> None:
                caller = self._caller("links")
                async with holding(caller.engine):  # U1: an agent update waits for the whole job
                    pages = (
                        scope
                        if scope is not None
                        else [page.id for page in await disk_call(lambda: self.kb.pages(kind="concept"))]
                    )
                    await job.count(parts_total=len(pages), parts_done=0)
                    await job.step("checking_discrepancies")
                    finished = 0

                    async def page_done() -> None:
                        nonlocal finished
                        finished += 1
                        await job.count(parts_done=finished)

                    found = await self.discrepancies.check_pages([(page_id, None) for page_id in pages],
                                                                 caller, job.log, page_done)
                    await job.step("finding_connections")

                    async def count(values: dict[str, int]) -> None:
                        await job.count(**values)

                    outcome = await self.connections.find(scope, caller, job.log, count,
                                                          profile=_profile_key(caller))
                await job.count(blocks_written=outcome.written)
                await disk_call(self.graph.refresh)
                await job.log(
                    f"Looked at {outcome.pages} concept page(s): {outcome.pairs} candidate pair(s) — "
                    f"{outcome.reused} reused unchanged, {outcome.declined} ruled out by the decision layer, "
                    f"{outcome.checked} checked by the agent in {outcome.batches} batch(es); "
                    f"{outcome.written} connection(s) written, {found} disagreement(s) marked."
                )
                self._touch()

            return await self.jobs.start("connections", None, "finding_connections", work)

    async def write_overview(self, folder_id: str) -> JobRecord:
        if self.jobs.running("folder_overview", folder_id):
            raise WikiBusy("The overview of this folder is already being written.")

        async def work(job: JobContext) -> None:
            caller = self._caller("overview")
            async with holding(caller.engine):  # U1: an agent update waits for the whole job
                await self.overviews.write(folder_id, caller, job.log)
            await disk_call(self.graph.refresh)
            await disk_call(self._refresh_index)

        return await self.jobs.start("folder_overview", folder_id, "writing_overview", work)

    async def recheck(self, page_id: str, block_id: str) -> JobRecord:
        await disk_call(self.rechecks.target, page_id, block_id)  # 404/409 before a job exists
        if self.jobs.running("recheck", page_id):
            raise WikiBusy("A statement of this page is already being rechecked.")
        self._touch()

        async def work(job: JobContext) -> None:
            caller = self._caller("recheck")
            async with holding(caller.engine):  # U1: an agent update waits for the whole job
                await self.rechecks.run(page_id, block_id, caller, job.log)

        return await self.jobs.start("recheck", page_id, "rechecking", work)

    async def check_recognition_again(self, material_id: str) -> JobRecord:
        """"Check recognition again" of a recording (B20): a ``corrections`` job on the chosen agent.

        Refused before a job exists when it can't do anything: not speech, still being made, the
        check is off, no ready agent, or the material is being added to the wiki right now.
        """
        record = await disk_call(self.kb.material_repo.get, material_id)
        if record is None:
            raise NotFound("Material not found.")
        if record.kind not in SPEECH_KINDS:
            raise NotSpeech()
        if record.status != "ready":
            raise MaterialBusy("The recording isn't finished yet. Check it when its text is ready.")
        if record.fragment_count == 0:
            raise MaterialBusy("No speech was recognised in this recording, so there is nothing to check.")
        choice = await disk_call(self.recognition_settings)
        if choice.off:
            raise RecognitionOff()
        engine = self._recognition_engine(choice)
        if engine is None:
            raise AgentNotReady(f"{NEEDS_CHECK_AGENT} {SET_UP_AGENT}")
        await self._require_ready_agent(NEEDS_CHECK_AGENT, engine)
        if self.jobs.running("corrections", material_id):
            raise WikiBusy("The recognition of this recording is already being checked.")
        material_jobs = await disk_call(self.ingest.list_jobs, material_id=material_id)
        if any(job.state == "running" for job in material_jobs):
            raise MaterialBusy("This material is being added to the wiki. Check it again when that finishes.")
        self._touch()

        async def work(job: JobContext) -> None:
            entries = await self.recognition.recheck(material_id, job.log)
            segs = {entry.seg for entry in entries if entry.state == "applied"}
            if segs:  # the wiki was built from the old text: take broken quotes down and refresh
                removed, refresh = await self._text_changed(material_id, segs)
                if removed:
                    await job.log(
                        f"{removed} statement(s) no longer matched the corrected text and were taken down."
                    )
                if refresh is not None:
                    await job.log("The wiki pages of this material are being refreshed.")

        return await self.jobs.start("corrections", material_id, "checking_recognition", work)

    # -- export ---------------------------------------------------------------

    def export_target(self, path: str) -> ExportTarget:
        return check_target(self.kb, path)

    async def export(self, path: str, *, overwrite: bool) -> JobRecord:
        """Export the wiki and the materials' .md into ``path`` (B20): an ``export`` job with progress.

        Refused before a job exists for a folder inside the library, an unusable path, or a
        non-empty folder the user didn't confirm. The result is a notification with the folder.
        """
        target = await disk_call(check_target, self.kb, path)
        if target.reason is not None:
            raise ExportRefused(target.reason)
        if target.non_empty and not overwrite:
            raise ExportRefused("The folder isn't empty. Confirm to replace files with the same names.")
        if self.jobs.running("export"):
            raise WikiBusy("An export is already running.")

        async def work(job: JobContext) -> None:
            def progress(done: int, total: int) -> None:
                self.ingest.jobs.update_counters(job.job_id, {"parts_done": done, "parts_total": total})

            name = Path(target.path).name or target.path
            try:
                result = await disk_call(
                    export_library, self.kb, target.path, overwrite=overwrite, progress=progress
                )
            except (KnowledgeError, OSError) as error:
                reason = error.message if isinstance(error, KnowledgeError) else (
                    f"SKAZ couldn't write there: {error.strerror or error}."
                )
                await disk_call(self.kb.notify, EXPORT_FAILED, "The export didn't finish",
                                body=f"Into “{name}”: {reason}", payload={"path": target.path})
                raise
            await job.log(
                f"Exported {result.pages} wiki page(s) and {result.materials} material(s) with "
                f"{result.footnotes} source footnote(s)."
            )
            await disk_call(
                self.kb.notify, EXPORT_DONE, "Export finished",
                body=f"{result.pages} wiki page(s) and {result.materials} material(s) are in “{name}”.",
                payload={"path": result.path, "pages": result.pages, "materials": result.materials},
            )

        return await self.jobs.start("export", None, "exporting", work)

    # -- corrections ----------------------------------------------------------

    async def change_correction(self, correction_id: str, action: str) -> CorrectionChange:
        return await self.corrections.change(correction_id, action)

    async def _text_changed(self, material_id: str, segs: set[int]) -> tuple[int, JobRecord | None]:
        """A correction changed the text: take down statements whose quote broke, then refresh."""
        removed = await disk_call(self._retract_unquoted, material_id, segs)
        job = None
        if removed:
            try:
                job = await self.ingest.request_ingest(material_id, kind="refresh")
            except KnowledgeError:
                job = None  # a running build checks its source again when it finishes
        return removed, job

    def _retract_unquoted(self, material_id: str, segs: set[int]) -> int:
        record = self.kb.material_repo.get(material_id)
        if record is None:
            return 0
        originals = {fragment.seg: fragment.text for fragment in self.kb.material_repo.fragments(material_id)}
        data = self.store.read_or_empty(material_id)

        def text_of(seg: int) -> str | None:
            original = originals.get(seg)
            return None if original is None else apply_to_text(original, data.for_seg(seg))

        marks = ", ".join("?" * len(segs))
        with self.kb.db.read() as connection:
            pages = [
                row[0]
                for row in connection.execute(
                    f"SELECT DISTINCT page_id FROM citations WHERE material_id = ? AND seg IN ({marks})",
                    (material_id, *sorted(segs)),
                )
            ]
        removed = 0
        with self.ctx.write_lock:
            for page_id in pages:
                try:
                    library, path = page_path(self.kb, page_id)
                except NotFound:
                    continue
                taken: list[str] = []

                def build(
                    document: PageDocument, page_id: str = page_id, taken: list[str] = taken
                ) -> PageDocument | None:
                    updated, result = retract_unquoted(document, material_id, text_of)
                    extra = self._explanations_of(page_id, set(result.removed))
                    if extra:
                        updated, result = retract_unquoted(document, material_id, text_of, also=extra)
                    taken[:] = result.removed
                    return updated if result.removed else None

                if rewrite(library, path, build):
                    reindex(self.kb, library, path)
                    self.kb.notification_repo.dismiss_missing_sides(page_id)
                    removed += len(taken)
        if removed:
            self.graph.refresh()
        return removed

    def _explanations_of(self, page_id: str, removed: set[str]) -> set[str]:
        with self.kb.db.read() as connection:
            rows = connection.execute(
                "SELECT block_a, block_b, explanation_id FROM wiki_discrepancies WHERE page_id = ?",
                (page_id,),
            ).fetchall()
        return {
            row["explanation_id"]
            for row in rows
            if row["explanation_id"] and (row["block_a"] in removed or row["block_b"] in removed)
        }

    # -- deleting and moving materials ---------------------------------------

    def delete_preview(self, material_id: str) -> DeletePlan:
        return plan_delete(self.kb, self.graph, material_id)

    def check_deletable(self, material_id: str) -> None:
        """Refuse before anything else lets go of the material (its speech session, QA E13)."""
        self._check_deletable(material_id)

    def _check_deletable(self, material_id: str) -> None:
        record = self.kb.material_repo.get(material_id)
        if record is None:
            raise NotFound("Material not found.")
        if record.status == "recording":
            raise StillRecording()
        if any(job.state == "running" for job in self.ingest.list_jobs(material_id=material_id)):
            raise MaterialBusy("This material is being added to the wiki. Wait until it finishes or stop it.")

    def delete_material(self, material_id: str) -> DeletePlan:
        with self.ctx.write_lock:
            self._check_deletable(material_id)
            plan = plan_delete(self.kb, self.graph, material_id)
            self.apply_removal(plan, {material_id: plan.title})
        return plan

    def apply_removal(self, plan: DeletePlan, titles: Mapping[str, str]) -> None:
        """Under the wiki writer lock. Optional post-commit work must not report a failed delete."""
        execute_delete(self.kb, plan)
        library = self.kb.require()
        for mid, title in titles.items():
            try:
                append_log(library, self.ingest.settings().language, title)
                self._retire_notices(mid)
            except (OSError, ValueError, KnowledgeError, sqlite3.Error) as error:
                logger.warning("Delete committed, wiki log update failed: %s", error_note(error))
        self._refresh_after_change()
        self._touch()

    def _refresh_after_change(self) -> None:
        try:
            self.graph.refresh()
            self._refresh_index()
        except (OSError, ValueError, KnowledgeError, sqlite3.Error) as error:
            logger.warning("Library updated, wiki refresh deferred: %s", error_note(error))

    def move_material(self, material_id: str, *, title: str | None, folder_id: str | None) -> MaterialDetail:
        self.move_with_warnings(material_id, title=title, folder_id=folder_id)
        return self.kb.material(material_id)

    def move_with_warnings(
        self, material_id: str, *, title: str | None, folder_id: str | None,
        expected_title: str | None = None, expected_folder_id: str | None = None,
    ) -> list[str]:
        with self.ctx.write_lock:
            journal = move_material(self.kb, material_id, title=title, folder_id=folder_id,
                                    expected_title=expected_title, expected_folder_id=expected_folder_id)
        if journal:
            logger.info("move %s: %d page(s) could not be updated", material_id, len(journal))
        self._refresh_after_change()
        return journal

    def _refresh_index(self) -> None:
        try:
            with self.ctx.write_lock:  # reads the page index, writes Wiki/index.md: one library write
                self._writer.refresh_index(self.ingest.settings().language)
        except (OSError, KnowledgeError) as error:
            logger.info("Wiki/index.md could not be refreshed: %s", error_note(error))

    # -- pages ----------------------------------------------------------------

    def page(self, page_id: str) -> PageDetail:
        with self.ctx.write_lock:
            retry_links(self.kb, pid=page_id)
        view = self.kb.page(page_id)
        targets = {target for entry in view.entries for target in block_link_targets(entry.text)}
        with self.kb.db.read() as connection:
            related, mentioned = self.graph.neighbours(page_id)
            refs = {
                pid: PageRefView(pid, kind, title)
                for pid, kind, title in connection.execute(
                    "SELECT id,kind,title FROM pages WHERE id IN (SELECT value FROM json_each(?))",
                    (json.dumps(related + mentioned),),
                )
                if view.kind in STUDY_KINDS or kind not in STUDY_KINDS
            }
            resolver = LinkResolver(self.kb.db, targets=targets) if targets else None

        names = []
        for folder_id in view.folders:
            folder = self.kb.folder_repo.get(folder_id)
            if folder is not None:
                names.append(folder.name)
        updated_at = None
        with contextlib.suppress(KnowledgeError, OSError):
            stamp = (self.kb.library_root / view.rel_path).stat().st_mtime
            updated_at = (
                datetime.fromtimestamp(stamp, UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
            )
        links = resolver.for_blocks((entry.id, entry.text) for entry in view.entries) if resolver else {}
        return PageDetail(view, [refs[x] for x in related if x in refs],
                          [refs[x] for x in mentioned if x in refs], names, updated_at, links)

    def wiki_file(self, name: str) -> tuple[str, list[LinkView]]:
        """``Wiki/index.md`` or ``Wiki/log.md`` as text with its links resolved (read-only view, B20).

        Not written yet (an empty wiki) is an empty text, not an error.
        """
        if name not in ("index", "log"):
            raise NotFound("Only the wiki index and log can be read here.")
        library = self.kb.require()
        try:
            text = (library.wiki_dir / f"{name}.md").read_text(encoding="utf-8")
        except FileNotFoundError:
            return "", []
        except UnicodeDecodeError as error:
            raise KnowledgeError(f"Wiki/{name}.md isn't readable text.") from error
        return text, LinkResolver(self.kb.db).links(text)

    def rename_page(self, page_id: str, title: str) -> PageDetail:
        """Rename a page; every link to it follows (B20). 409 for a taken name, 422 for a bad one."""
        with self.ctx.write_lock:
            before = self.kb.page_repo.get(page_id)
            renamed = rename_page(self.kb, self.graph, page_id, title)
            if (before is not None and before.kind not in STUDY_KINDS
                    and renamed.stem != Path(before.rel_path).stem):
                if before.kind == "concept":
                    review.keep(self.kb, page_id)
                append_page_log(self.kb.require(), self.ingest.settings().language,
                                f"{Path(before.rel_path).stem} → {renamed.stem}", renamed=True)
        self.graph.refresh()
        self._refresh_index()
        self._touch()
        return self.page(page_id)

    def page_delete_preview(self, page_id: str) -> PageDeletePlan:
        return plan_page_delete(self.kb, self.graph, page_id)

    def delete_page(self, page_id: str, *, expected: str | None = None) -> PageDeletePlan:
        """Delete a page: links to it are unlinked, its sources stay (B20)."""
        with self.ctx.write_lock:
            plan = plan_page_delete(self.kb, self.graph, page_id)
            if expected and hashlib.sha256(plan.original).hexdigest() != expected:
                raise PageChanging("This page changed. Please check again.")
            execute_page_delete(self.kb, plan)
            if plan.page.kind == "concept":
                count_deleted(self.kb)
            if plan.page.kind not in STUDY_KINDS:  # Wiki/log.md is the wiki's chronicle
                append_page_log(self.kb.require(), self.ingest.settings().language, plan.page.title)
            for listener in self.page_deleted:
                listener(page_id)
            for item in self.kb.notifications():
                subject = item.subject or {}
                about = subject.get("id") == page_id or item.payload.get("page_id") == page_id
                if about and not item.dismissed_at:
                    self.kb.dismiss_notification(item.id)
        self.graph.refresh()
        self._refresh_index()
        self._touch()
        return plan

    def merge_page(self, page_id: str, into_id: str) -> str:
        with self.ctx.write_lock, manual_change("Merged pages"):
            key = merge(self.kb, self.graph, page_id, into_id)
        self._refresh_after_change()
        self._touch()
        return key

    def undo_merge(self, undo_id: str) -> None:
        with self.ctx.write_lock, manual_change("Undid merge"):
            recovery.restore(self.kb, undo_id, self.ingest.text_layer, merge=True)
        self._refresh_after_change()
        self._touch()

    def pages_to_check(self) -> list[review.ReviewPage]:
        with self.ctx.write_lock:
            return review.offer(self.kb, self.graph)

    def check_page(self, page_id: str, choice: str, revision: str) -> str | None:
        with self.ctx.write_lock:
            current = review.offer(self.kb, self.graph, page_id)
            if not current or current[0].revision != revision:
                raise PageChanging("This page changed or no longer needs checking. Please check again.")
            if choice == "keep":
                review.keep(self.kb, page_id)
                return None
            if choice != "delete":
                raise KnowledgeError("Choose Keep or Delete.")
            return self.delete_page(page_id, expected=current[0].file_sha256).undo_id

    def deleted_pages(self) -> list[recovery.DeletedPage]:
        with self.ctx.write_lock:
            return recovery.recent(self.kb)

    def bring_back(self, undo_id: str) -> list[str]:
        with self.ctx.write_lock:
            warnings = recovery.restore(self.kb, undo_id, self.ingest.text_layer)
        self._refresh_after_change()
        self._touch()
        return warnings

    def page_file(self, page_id: str) -> str:
        """Absolute path of a page's file (404 when the page or its file is gone)."""
        _library, path = page_path(self.kb, page_id)
        return str(path)

    def _edited(self, page_id: str) -> PageDetail:
        self.graph.refresh()
        self._touch()
        return self.page(page_id)

    def _user_edit(self, page_id: str, edit: Callable[[], object]) -> PageDetail:
        """A manual edit (C1-a, user decisions 2026-10-21, 4–5): a connection it takes away is never
        suggested again, and the page waits for the next connection run at once."""
        with self.ctx.write_lock, manual_change():
            before = linked_pages(self.kb.db, page_id)
            edit()
            after_user_edit(self.kb.db, page_id, before)
        return self._edited(page_id)

    def restore_page(self, page_id: str, version: int) -> PageDetail:
        return self._user_edit(page_id, lambda: history.restore(self.kb, page_id, version))

    def update_block(self, page_id: str, block_id: str, text: str, *,
                     expected: str | None = None) -> PageDetail:
        """``expected`` (P2 «Fix in wiki»): checked inside the write — ``BlockChanged`` when it differs."""
        return self._user_edit(page_id, lambda: update_block(self.kb, page_id, block_id, text,
                                                             expected=expected))

    def save_note(self, note: KbSaveNote) -> PageDetail:
        with self.ctx.write_lock, manual_change():
            page_id = publish(self.kb, note)
            after_user_edit(self.kb.db, page_id, set())
            self._refresh_index()
        return self._edited(page_id)

    def add_note(
        self, page_id: str, text: str, *, after_block_id: str | None, section: str | None
    ) -> PageDetail:
        return self._user_edit(page_id, lambda: add_note(
            self.kb, page_id, text, after_block_id=after_block_id, section=section))

    def delete_note(self, page_id: str, block_id: str) -> PageDetail:
        """Delete the user's note, or a connection SKAZ wrote (remembered as the user's removal)."""
        return self._user_edit(page_id, lambda: delete_note(self.kb, page_id, block_id))

    # -- changes by chat agents (0.3.1 P: applied by SKAZ after the user allowed them) ----------

    @property
    def write_lock(self) -> threading.RLock:
        """The one library write lock (re-entrant); hold it only in worker threads."""
        return self.kb.writing()

    def after_change(self) -> None:
        """An agent's change landed or was undone: the graph and ``Wiki/index.md`` follow."""
        self.graph.refresh()
        self._refresh_index()
        self._touch()

    def check_graph_folder(self, folder_id: str | None) -> None:
        if folder_id is not None and self.kb.folder_repo.get(folder_id) is None:
            raise NotFound("Folder not found.")

    def graph_view(self, folder_id: str | None) -> Graph:
        self.check_graph_folder(folder_id)
        return self.graph.graph(folder_id)

    def rescan(self) -> int:
        """Full rescan of the library; returns how many pages were added, changed or removed."""

        def pages() -> dict[str, str]:
            return {page.id: page.file_sha256 for page in self.kb.pages()}

        before = pages()
        self.kb.rescan()
        self.kb.require()
        after = pages()
        return sum(1 for page_id in before.keys() | after.keys() if before.get(page_id) != after.get(page_id))

    # -- background -----------------------------------------------------------

    async def start(self) -> None:
        """App lifespan: watch ``Wiki/`` for outside edits and run background connections when allowed."""
        if self._loop_task is None:
            self._loop_task = asyncio.create_task(self._loop(), name="kb-wiki-watch")

    async def _loop(self) -> None:
        next_cleanup = time.monotonic() + 3600
        while True:
            await asyncio.sleep(INTERVAL_S)
            try:
                # A scan that left out unreadable entries (iCloud still syncing) tries again (QA E9).
                if time.monotonic() >= next_cleanup:
                    await disk_call(recovery.expire, self.kb)
                    next_cleanup = time.monotonic() + 3600
                await disk_call(self.kb.retry_unreadable)
                if await disk_call(self.watcher.check):
                    await disk_call(self.graph.refresh)
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception as error:  # one bad tick never stops the watcher
                logger.error("wiki watcher tick failed: %s", error_note(error))

    async def tick(self) -> JobRecord | None:
        """Start background "Find connections" when the user allowed it, SKAZ is idle and the wiki changed."""
        if self.kb.held:
            return None
        if not (await disk_call(self.ingest.settings)).background_connections:  # a database read
            return None
        if self.ingest.busy or self.busy:  # ingest.busy: also a finished build about to start follow-ups
            self._touch()
            return None
        if self.clock() - self._last_activity < self.idle_after_s:
            return None
        signature = await disk_call(self.graph.signature)
        if signature == self._background_signature:
            return None
        try:
            job = await self.find_connections()
        except KnowledgeError:
            return None
        self._background_signature = signature
        return job

    async def close(self) -> None:
        await self.note_drafts.close()
        if self._loop_task is not None:
            self._loop_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._loop_task
            self._loop_task = None
        await disk_call(self.watcher.close)
        for task in list(self._post_tasks):
            task.cancel()
        if self._post_tasks:
            await asyncio.gather(*self._post_tasks, return_exceptions=True)
        await self.jobs.close()
