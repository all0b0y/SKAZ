"""Seams between the knowledge areas, connected in one place.

* The S1 instruction detector is the ingest layer-5 output check (W1).
* The decision layer the user chose *now* (D1) answers ingest's "which page"
  questions; when it is off, ingest asks the writing model and logs that.
* Wiki engines resolve through the engine registry (A2); an unknown engine
  yields ``None`` (the job fails with a plain reason) — never a silent
  substitute. Claude Code and Hermes reach the SKAZ tools through per-run
  MCP tokens of the A1 server (``McpGrants``).
* The wiki after ingest (W2): recognition corrections and their check, the
  discrepancy hook, notification actions (``wire_wiki``).
* The first finished speech material (a recording or an imported audio/video
  file or link) offers the local decision model once, when no decision provider
  is chosen (``corrections/offer.py``, user decision X2-8, X5).
* A new material (S1 documents, S2 finished speech — never a paused
  recording) is added to the wiki when the wiki settings say so (decision
  15), and a restored fragment re-runs its material (decision 41).
"""
from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable, Mapping, Sequence

from ..native_io import disk_call
from .agents.engine import AgentEngine, EngineId, ToolSpec
from .agents.mcp_access import McpAccess as EngineMcpAccess
from .agents.registry import ENGINE_IDS
from .corrections.offer import AutoFixesOffer
from .decisions.protocol import Answer, DeciderId, DecisionLayer, Question, Undecided
from .decisions.service import DecisionService
from .ids import new_id
from .ingest.execution import ExecutionScope, current_execution, execution_scope
from .ingest.jobs import JobKind, JobRecord
from .ingest.service import IngestService
from .logsafe import error_note
from .mcp.server import McpServer
from .mcp.tokens import McpRunScope
from .service import KnowledgeService
from .sources.guard.detector import Detection, detect_instruction
from .sources.material_info import wiki_states
from .sources.service import SourceEvent, SourceService
from .speech.link_failures import LinkFailures
from .speech.service import SpeechService
from .wiki.service import WikiService

log = logging.getLogger(__name__)

DECISIONS_OFF = "The decision layer is off; the writing model decides."


class GuardDetector:
    """S1 layer-3 detector behind the ingest ``InstructionDetector`` protocol."""

    def detect(self, text: str) -> Sequence[Detection]:
        detection = detect_instruction(text)
        return [detection] if detection is not None else []


class McpGrants:
    """A2's ``McpAccessProvider`` over the A1 MCP server: a token per run, limited to its tools."""

    def __init__(self, server: McpServer) -> None:
        self._server = server

    def grant(self, run_id: str, tools: tuple[ToolSpec, ...]) -> EngineMcpAccess:
        token = self._server.issue_mcp_token(McpRunScope(run_id, frozenset(tool.name for tool in tools)))
        return EngineMcpAccess(self._server.url, token)

    def revoke(self, run_id: str) -> None:
        self._server.revoke_run(run_id)


class CurrentDecisions:
    """Whatever decision layer is selected at the moment of each question."""

    def __init__(self, current: Callable[[], DecisionLayer | None],
                 ready: Callable[[], bool] | None = None) -> None:
        self._current = current
        self._ready = ready

    def current_layer(self) -> DecisionLayer | None:
        """Resolve once when a request and its checkpoint must name the same model."""
        return self._current()

    def ready(self) -> bool:
        """A layer is chosen and can answer (local model downloaded / cloud consent and key)."""
        if self._current() is None:
            return False
        return self._ready() if self._ready is not None else True

    @property
    def id(self) -> DeciderId:
        layer = self._current()
        return layer.id if layer is not None else "local"

    async def ask(self, question: Question) -> Answer:
        layer = self._current()
        if layer is None:
            return Undecided(DECISIONS_OFF)
        return await layer.ask(question)

    async def ask_many(self, questions: Sequence[Question]) -> Sequence[Answer]:
        layer = self._current()
        if layer is None:
            return [Undecided(DECISIONS_OFF) for _ in questions]
        return await layer.ask_many(questions)


#: Settings key of the user's "to wiki" choice for a speech material still being imported (decision 15).
CHOICE_KEY = "wiki.add_choice."


class AutoIngest:
    """Starts ingest from source events, which may fire on any thread.

    Decision 15: the "to wiki" switch of a new file, link or text is the user's, whatever Settings →
    Wiki says (the settings only give its default). Documents carry the choice in their event; an
    audio/video import finishes later, so its choice is kept (``remember``, called by the speech
    service from ``ImportInput.to_wiki`` before the import can finish) until it does — in the
    knowledge settings, so an import resumed after a restart still follows it.
    """

    def __init__(self, kb: KnowledgeService, ingest: IngestService) -> None:
        self._kb = kb
        self._ingest = ingest
        self._loop: asyncio.AbstractEventLoop | None = None
        #: Started ingest requests, held until done (the loop keeps only weak references to tasks).
        self.running: set[asyncio.Task[None]] = set()

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def remember(self, material_id: str, to_wiki: bool | None) -> None:
        """The user's choice for a material that becomes ready later (speech import, video link)."""
        if to_wiki is not None:
            self._kb.settings.set(CHOICE_KEY + material_id, to_wiki)

    def _choice(self, material_id: str) -> bool | None:
        value = self._kb.settings.get(CHOICE_KEY + material_id)
        if value is None:
            return None
        self._kb.settings.set(CHOICE_KEY + material_id, None)
        return value is True

    def wants(self, event: SourceEvent) -> bool:
        if event.kind == "fragment_restored":
            return self._restore_reruns(event.material_id)
        found = self._kb.material_repo.get(event.material_id)
        if found is not None and found.fragment_count == 0:
            if event.to_wiki is None:
                self._choice(event.material_id)  # a kept choice is used up all the same
            return False  # nothing was recognised or extracted: the wiki has nothing to use (user bug 1016-2)
        choice = event.to_wiki if event.to_wiki is not None else self._choice(event.material_id)
        if choice is not None:
            return choice
        material = self._kb.material_repo.get(event.material_id)
        if material is None:
            return False
        settings = self._ingest.settings()
        return settings.auto_add_text if material.kind == "text" else settings.auto_add_files_links

    def _restore_reruns(self, material_id: str) -> bool:
        """Review L2: a restored fragment re-runs the material only if the wiki has (or tried to add) it,
        or Settings → Wiki add this kind by themselves — never a material the user kept out."""
        state = wiki_states(self._kb.db, [material_id]).get(material_id)
        if state is not None and state.state != "not_in_wiki":
            return True
        material = self._kb.material_repo.get(material_id)
        if material is None:
            return False
        settings = self._ingest.settings()
        return settings.auto_add_text if material.kind == "text" else settings.auto_add_files_links

    def material_finished(self, material_id: str) -> None:
        """A recording was stopped or an import completed (speech, S2)."""
        self(SourceEvent("material_ready", material_id))

    def __call__(self, event: SourceEvent) -> None:
        if not self.wants(event):
            return
        coroutine = self._start(event.material_id)
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is not None:
            task = running.create_task(coroutine)
            self.running.add(task)
            task.add_done_callback(self.running.discard)
        elif self._loop is not None and self._loop.is_running():
            asyncio.run_coroutine_threadsafe(coroutine, self._loop)
        else:
            coroutine.close()
            log.warning("No running loop to add material %s to the wiki", event.material_id)

    async def _start(self, material_id: str) -> None:
        try:
            await self._ingest.request_ingest(material_id)
        except Exception as error:
            # Busy (already running) or not ready: the user can still press "Add to wiki".
            # Ids and types only: the reason can name the material (logsafe).
            log.info("Automatic ingest of %s did not start: %s", material_id, error_note(error))


def engine_resolver(engines: Mapping[EngineId, AgentEngine],
                    default: Callable[[], str | None]) -> Callable[[str | None], AgentEngine | None]:
    """The wiki engine, or the app's default engine (Settings → Models) when none is chosen."""
    def resolve(engine_id: str | None) -> AgentEngine | None:
        wanted = engine_id or default()
        return engines.get(wanted) if wanted is not None and wanted in ENGINE_IDS else None

    return resolve


def wire_wiki(wiki: WikiService) -> WikiService:
    """Area W2: corrections layer, recognition check, discrepancy hook, notification kinds (one line)."""
    wiki.connect()
    wiki.ingest.continue_follow_ups = follow_up_continuer(wiki)
    return wiki


def follow_up_continuer(
    wiki: WikiService,
) -> Callable[[str, Sequence[JobKind]], Awaitable[JobRecord | None]]:
    """C1-d Continue of a material whose overview/connections paused at its wiki budget: only that
    work runs again, under a new execution root of the material — another budget portion, the wiki
    choice of now. Finished connection pairs are not checked again (``Connections.find`` keeps them)."""
    async def run(material_id: str, kinds: Sequence[JobKind]) -> JobRecord | None:
        record = await disk_call(wiki.kb.material_repo.get, material_id)
        if record is None:
            return None
        ingest = wiki.ingest
        root = new_id("job")  # the root of this portion; its jobs carry it, it has no row of its own
        scope = current_execution() or ExecutionScope(
            wiki.kb.db, root, root, ingest.profile(), budget=ingest.settings().budget,
            material_id=material_id)
        started: JobRecord | None = None
        # Each kind on its own: one busy with another run (a wiki-wide connection run, this folder's
        # overview) starts right after it in the background instead of refusing Continue.
        with execution_scope(scope):
            if "folder_overview" in kinds:
                folder_id = record.folder_id
                started = await wiki.start_when_free("folder_overview", folder_id,
                                                     lambda: wiki.write_overview(folder_id))
            if "connections" in kinds:
                pages = [page.id for page in await disk_call(lambda: wiki.kb.pages(kind="concept"))
                         if material_id in page.sources]
                started = await wiki.start_when_free("connections", None,
                                                     lambda: wiki.find_connections(pages))
        return started

    return run


def wire(
    kb: KnowledgeService,
    ingest: IngestService,
    sources: SourceService,
    decisions: Callable[[], DecisionLayer | None],
    engines: Mapping[EngineId, AgentEngine],
    default_engine: Callable[[], str | None] = lambda: "codex",
    decisions_ready: Callable[[], bool] | None = None,
) -> AutoIngest:
    ingest.detector = GuardDetector()
    ingest.decisions = CurrentDecisions(decisions, decisions_ready)
    ingest.engines = engine_resolver(engines, default_engine)
    auto = AutoIngest(kb, ingest)
    sources.subscribe(auto)
    return auto


def wire_speech(kb: KnowledgeService, speech: SpeechService) -> LinkFailures:
    """S3: a video link that fails after it was added raises ``link_failed`` with its actions."""
    failures = LinkFailures(kb, speech)
    failures.register()
    return failures


def wire_fixes_offer(kb: KnowledgeService, speech: SpeechService,
                     decisions: DecisionService) -> AutoFixesOffer:
    """X2-8: the one-time "turn on automatic fixes" offer at the first finished speech material."""
    offer = AutoFixesOffer(kb, decisions)
    offer.register()
    speech.on_finished(offer.material_finished)
    return offer
