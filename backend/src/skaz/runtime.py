"""Process-wide wiring. One instance lives on ``app.state.runtime``."""

from __future__ import annotations

import asyncio
import os
from contextlib import suppress
from datetime import timedelta
from typing import Any, cast

import httpx

from .activity import ActivityLog
from .asr_providers import describe_providers
from .capabilities import describe
from .catalog import ProviderCatalogs
from .config import AppConfig, adopt_legacy_database
from .db import Database
from .gateways.asr import LocalModelPreparations
from .gateways.codex_connection import CodexConnection
from .import_service import ImportService
from .knowledge.account_service import AccountService
from .knowledge.agents.background_registry import BackgroundAgentRegistry
from .knowledge.agents.codex import CodexEngine
from .knowledge.agents.engine import EngineId
from .knowledge.agents.hub import build_agents_hub
from .knowledge.agents.runtime_mode import bb_desktop_mode
from .knowledge.agents.tools import ToolRegistry
from .knowledge.agents.web import link_host
from .knowledge.agents.web_runner import CodexSearch, EngineSearch, Searcher, WebSearchRunner
from .knowledge.chats import ChatService
from .knowledge.chats.store import ChatRepository
from .knowledge.chats.wiki_fix import WikiFixes
from .knowledge.decisions.service import DecisionService
from .knowledge.extensions.service import Extensions
from .knowledge.extensions.setup_reader import SetupReader
from .knowledge.extensions.tools import attach as attach_external_tools
from .knowledge.ingest.service import IngestService
from .knowledge.mcp import McpServer
from .knowledge.mcp.bb_me import BbMeEdits
from .knowledge.mcp.bb_runtime import BbChatMcp
from .knowledge.mcp.bb_wiki_fix import BbWikiFixes
from .knowledge.me.access import SECRETS_DIR, bind_graph, legacy_retired
from .knowledge.me.adapters import study_observer
from .knowledge.me.graph import GraphUnavailable, MeGraphStore
from .knowledge.me.tools import attach as attach_me_tools
from .knowledge.me.tools import graph_search_tool
from .knowledge.me.tools import graph_tool as me_graph_tool
from .knowledge.memory.service import ChatMemory
from .knowledge.permissions.ask_tool import ask_tool
from .knowledge.permissions.broker import PermissionBroker
from .knowledge.permissions.browser_policy import BrowserPolicy
from .knowledge.permissions.browser_tools import BrowserTools
from .knowledge.permissions.questions import QuestionBroker
from .knowledge.permissions.search_rules import SearchRulesStore, covered
from .knowledge.permissions.source_scope import ChatSourceScopes
from .knowledge.permissions.store import ControlStore
from .knowledge.permissions.waits import RunWaits
from .knowledge.permissions.web_read import WebPageReader
from .knowledge.permissions.web_search import WebSearchBroker, WebSearchStore
from .knowledge.permissions.web_tool import web_search_tool
from .knowledge.permissions.wiki_tools import WikiEditor
from .knowledge.service import KnowledgeService
from .knowledge.settings.health import SettingsHealth
from .knowledge.settings.keys import KeyChecks
from .knowledge.sources.links import ytdlp_probe
from .knowledge.sources.service import SourceService
from .knowledge.speech import create_speech_service
from .knowledge.speech.dictation import Dictation
from .knowledge.study.bb_consent import StudyConsent
from .knowledge.study.judge import make_judge
from .knowledge.study.plan import PlanApproval
from .knowledge.study.service import StudyService
from .knowledge.study.tools import StudyTools
from .knowledge.wiki.service import WikiService
from .knowledge.wiring import McpGrants, wire_fixes_offer, wire_speech, wire_wiki
from .knowledge.wiring import wire as wire_knowledge
from .live_store import LiveStore
from .native_io import disk_call
from .native_stream import NativeStream
from .schemas import CLOUD_PROVIDERS, Settings, Task
from .secrets import FileSecretStore, SecretStore
from .settings_store import TASKS, SettingsStore, StoredSettings
from .verifications import note


class Runtime:
    def __init__(
        self,
        config: AppConfig,
        *,
        secret_store: SecretStore | None = None,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        config.validate_me_graph_profile()
        config.data_dir.mkdir(parents=True, exist_ok=True)
        # Must run before the database is opened, or SQLite creates an empty
        # skaz.sqlite3 beside the pre-rename file and the install looks wiped.
        adopt_legacy_database(config)
        self.config = config
        self.activity_log = ActivityLog(config.activity_log_capacity)
        self.db = Database(config.db_path)
        #: The Codex app-server sign-in/connection the knowledge agents run on (areas A1/A2).
        self.codex_connection = CodexConnection(config.data_dir / "codex" / "account")
        self.live_store = LiveStore(self.db)
        self.live_store.recover_interrupted()
        #: Knowledge wiki: its own knowledge.sqlite3; touches Documents only after an explicit connect.
        self.kb = KnowledgeService(
            config.data_dir, documents_dir=config.documents_dir,
            documents_sandbox=config.documents_sandbox,
        )
        self.kb_me_graph = None if config.use_legacy_me else MeGraphStore(
            config.data_dir / SECRETS_DIR, admitted=frozenset(), unknown_reply_lifetime=timedelta(days=30),
            source_committed=ChatRepository(self.kb.db).source_change_committed, database=self.kb.db,
        )
        self.kb_me_migration: asyncio.Task[bool] | None = None
        if self.kb_me_graph is not None:
            bind_graph(self.kb, self.kb_me_graph)
            if not self.kb_me_graph.needs_migration():
                with suppress(GraphUnavailable):
                    self.kb_me_graph.open()
        #: Ingest (W1); its detector/decisions/engines are connected by ``wire_knowledge`` below.
        self.kb_ingest = IngestService(self.kb)
        #: Read-only SKAZ agent tools: listed by the MCP server and given to Codex as dynamicTools.
        self.kb_tools = ToolRegistry(self.kb)
        self.kb_mcp = McpServer(self.kb_tools, url=f"http://{config.host}:{config.port}/kb/mcp")
        self.kb_bb_mcp = BbChatMcp(self.kb, port=config.port)
        #: Runs waiting for the user (permission or question): their answer deadline stands still (0.3.1 P).
        self.kb_waits = RunWaits()
        #: Agents' wiki changes wait for Allow / Allow in this chat / Deny here (0.3.1 P).
        self.kb_permissions = PermissionBroker(ControlStore(self.kb.db), self.kb_waits)
        self.kb_bb_me = BbMeEdits(self.kb_me_graph, self.kb_permissions, self.kb_bb_mcp.product_ref) if (
            self.kb_me_graph is not None
        ) else None
        if self.kb_bb_me is not None:
            self.kb_bb_mcp.register_me_tool(self.kb_bb_me.tool())
            self.kb_bb_mcp.register_me_tool(self.kb_bb_me.search_tool())
        self.kb_codex = CodexEngine(self.codex_connection, self.kb_tools, waits=self.kb_waits)
        #: Adding documents, links and pasted text to the knowledge library (area S1).
        self.kb_sources = SourceService(self.kb, video_probe=ytdlp_probe)
        #: Agent engines (Codex, Claude Code, Hermes): statuses, installs, sign-in; nothing runs until asked.
        self.kb_agents = build_agents_hub(config.data_dir, settings=self.kb.settings,
                                          codex=self.codex_connection, codex_engine=self.kb_codex,
                                          route_problem=lambda engine, model: self.accounts.route_problem(
                                              engine, model),
                                          route_revision=lambda: self.accounts.route_revision(),
                                          desktop_browser=(config.browser_bridge.available
                                                           if config.browser_bridge is not None else None),
                                          mcp=McpGrants(self.kb_mcp))
        self.kb_background_agents = BackgroundAgentRegistry(
            lambda: self.kb_agents.registry, release=bb_desktop_mode(),
        )
        # Keys live beside the app's own data, not in the OS keychain: see
        # secrets.py for why a keychain item cannot work in the shipped bundle.
        self.secrets: SecretStore = secret_store or FileSecretStore(config.data_dir / "secrets")
        self.http = http_client or httpx.AsyncClient(timeout=config.request_timeout_s)
        self.accounts = AccountService(self)
        #: Wiki decision layer (System One): provider choice, local llama-server, journal.
        self.kb_decisions = DecisionService(
            self.kb.db, self.kb.settings, data_dir=config.data_dir, http=self.http,
            api_key=lambda: self.secrets.get("openrouter"), activity=self.activity_log,
            engine=self.kb_background_agents.require_known,
        )
        #: Seams between the knowledge areas (detector, decisions, engines, auto-ingest).
        self.kb_auto_ingest = wire_knowledge(
            self.kb, self.kb_ingest, self.kb_sources, self.kb_decisions.layer,
            self.kb_background_agents.engines, self.kb_background_agents.configured_default,
            decisions_ready=self.kb_decisions.ready,
        )
        #: The wiki after ingest (W2): corrections, discrepancies, edits, deletion, connections, graph.
        self.kb_wiki = wire_wiki(WikiService(self.kb, self.kb_ingest))
        #: General chats (C1): answers through the engine registry with the SKAZ tools, no queues.
        #: The four wiki tools of chat agents: checked, asked, applied by SKAZ's writer, undoable (0.3.1 P).
        self.kb_wiki_edits = WikiEditor(self.kb, self.kb_wiki, self.kb_permissions,
                                        language=lambda: self.kb_ingest.settings().language,
                                        text_layer=lambda: self.kb_ingest.text_layer)
        self.kb_tools.add(self.kb_wiki_edits.tools())
        self.kb_bb_mcp.register_wiki_tools(self.kb_wiki_edits.tools(runs=self.kb_bb_mcp.wiki_ref))
        #: Agents' questions (Hermes ``clarify``, ``skaz_ask_user``) wait for the user here (0.3.1 P).
        self.kb_questions = QuestionBroker(self.kb_permissions.store, self.kb_waits)
        #: Flashcards and tests (0.3.1 S): blocks in chats, FSRS, "Save to wiki", deck pages.
        self.kb_study = StudyService(self.kb, self.kb_wiki,
                                     language=lambda: self.kb_ingest.settings().language,
                                     text_layer=lambda: self.kb_ingest.text_layer)
        self.kb_bb_mcp.bindings.study = self.kb_study
        self.kb_bb_mcp.bindings.text_layer = self.kb_ingest.text_layer
        #: W-2: agents' own web searches wait for Allow once / Allow in this chat / Deny here.
        self.kb_web = WebSearchBroker(WebSearchStore(self.kb.db), self.kb_waits)

        def _forget_bb_activation(activation_id: str) -> None:
            target_loop: asyncio.AbstractEventLoop | None = None
            try:
                target_loop = asyncio.get_running_loop()
            except RuntimeError:
                futures_maps: tuple[dict[str, asyncio.Future[Any]], ...] = (
                    self.kb_permissions._futures,
                    self.kb_questions._futures,
                    self.kb_web._futures,
                )
                for futures_map in futures_maps:
                    fut = next(iter(futures_map.values()), None)
                    if fut is not None:
                        target_loop = fut.get_loop()
                        break
            if target_loop is None or target_loop.is_closed():
                return

            async def _cancel_waits(run_id: str) -> None:
                await self.kb_permissions.cancel_run(run_id)
                await self.kb_questions.cancel_run(run_id)
                await self.kb_web.cancel_run(run_id)

            def _schedule(
                aid: str = activation_id,
                loop_ref: asyncio.AbstractEventLoop = target_loop,
            ) -> None:
                loop_ref.create_task(_cancel_waits(aid))

            target_loop.call_soon_threadsafe(_schedule)

        self.kb_bb_mcp.on_forget(_forget_bb_activation)
        #: N7: the user's search rules (Settings → Search, a chat's changes); every web search obeys them.
        self.kb_search_rules = SearchRulesStore(self.kb.db, self.kb.settings)
        self.kb_web.rules = self.kb_search_rules.active  # a snapshot per request (Q1 n78 L-1)
        self.kb_web.current = self.kb_search_rules.active
        self.kb_web.spend = self.kb_search_rules.spend_once  # only when a search is allowed
        self.kb_chats = ChatService(self.kb, agents=lambda: self.kb_agents.registry, tools=self.kb_tools,
                                    text_layer=lambda: self.kb_ingest.text_layer,
                                    permissions=self.kb_permissions, questions=self.kb_questions,
                                    study=self.kb_study, web=self.kb_web,
                                    sources=lambda: self.kb_sources)
        self.kb_bb_mcp.product_ended = self.kb_chats.product_ended
        if self.kb_bb_me is not None:
            def invalidate_bb_memory() -> None:
                if self.kb_bb_me is not None:
                    self.kb_bb_me.reader.invalidate()
                self.kb_bb_mcp.bindings.deliveries.invalidate_memory()

            self.kb_chats.invalidate_bb_memory = invalidate_bb_memory
        self.kb_chats.background_engine = self.kb_background_agents.select
        if self.kb_me_graph is None and not legacy_retired(self.kb):
            attach_me_tools(self.kb_chats)
        elif self.kb_me_graph is not None:
            self.kb_tools.add((me_graph_tool(self.kb_chats, self.kb_me_graph),
                               graph_search_tool(self.kb_chats, self.kb_me_graph)))
            self.kb_study.capture_activity = study_observer(self.kb_me_graph)
        #: N6: an agent being installed / repaired / updated keeps its queued session deletions (no attempt).
        self.kb_chats.hold_deletions = lambda engine: (
            self.kb_agents.installs.running_for(cast(Any, engine)) is not None)
        self.kb_extensions = Extensions(
            self.kb, FileSecretStore(self.config.data_dir / "secrets" / "apps"))
        self.kb_bb_mcp.on_forget(self.kb_extensions.calls.forget)
        self.kb_chats.external_skill_state = self.kb_extensions.skill_session_state
        self.kb_tools.add(attach_external_tools(
            self.kb_extensions, self.kb_chats, self.kb_permissions, self.kb_sources,
        ))
        from .knowledge.extensions.tools import attach_bb as attach_bb_external_tools

        self.kb_bb_mcp.register_external_tools(attach_bb_external_tools(
            self.kb_extensions, self.kb_permissions, self.kb_bb_mcp.turn_ref, sources=self.kb_sources,
            turn=self.kb_bb_mcp.setup_turn, earlier=self.kb_bb_mcp.setup_earlier,
            given=self.kb_bb_mcp.setup.allows, named=self.kb_bb_mcp.setup.names,
            setup_read=lambda chat: self.kb_bb_mcp.bindings.deliveries.setup_read(chat, mark=True),
            setup_active=self.kb_bb_mcp.setup.on, setup_turn=self.kb_bb_mcp.setup.install_turn,
        ))
        self.kb_wiki_edits.runs = self.kb_chats.run_ref
        #: N7-4: a chat's «Use only these sources» / «Exclude from this chat», kept by the library tools.
        chat_sources = ChatSourceScopes(self.kb_chats.run_ref, self.kb_search_rules)
        self.kb_tools.scope = chat_sources
        self.kb_study_tools = StudyTools(self.kb_study, self.kb_chats.run_ref)
        self.kb_study_tools.scope = chat_sources  # narrows «Unclear» before wrapping it (Q1)
        self.kb_tools.add(self.kb_study_tools.tools())
        #: A BB chat makes decks and tests too; each one goes to Study at once (one entity with Study).
        consent = StudyConsent(self.kb_questions)
        self.kb_bb_study_tools = StudyTools(self.kb_study, self.kb_bb_mcp.turn_ref, bb=True, consent=consent,
                                            plans=PlanApproval(self.kb_questions))
        self.kb_bb_study_tools.scope = self.kb_bb_mcp
        self.kb_bb_mcp.register_study_tools(self.kb_bb_study_tools.tools())
        self.kb_study.bb_requests = self.kb_bb_mcp.turn_request
        self.kb_study.judge = make_judge(self.kb, lambda: self.kb_background_agents)
        #: Episodes and facts from the user's chats, read in the background and tidied once a day.
        self.kb_memory = ChatMemory(self.kb, lambda: self.kb_background_agents)
        #: SKAZ's own question tool for agents whose native one can't work with SKAZ (Q-A1).
        self.kb_tools.add((ask_tool(self.kb_questions, self.kb_chats.run_ref),))
        self.kb_bb_mcp.register_ask_tool(ask_tool(
            self.kb_questions, self.kb_bb_mcp.turn_ref, bb=True, study=consent.normalize,
        ))
        self._wire_web_tools()
        #: P2: «Fix in wiki» — the agent's checked proposal after «That’s wrong», written only on the
        #: user's click, as the user's own edit.
        self.kb_wiki_fixes = WikiFixes(self.kb, self.kb_chats, lambda: self.kb_wiki)
        self.kb_tools.add(self.kb_wiki_fixes.tools())
        self.kb_bb_wiki_fixes = BbWikiFixes(
            self.kb_wiki_fixes, self.kb_permissions, self.kb_bb_mcp.wiki_fix_ref,
        )
        self.kb_bb_mcp.register_wiki_fix(self.kb_bb_wiki_fixes.tool())
        self.settings_store = SettingsStore(self.db)
        self.catalogs = ProviderCatalogs(self.http, self.secrets, config.data_dir)
        #: File imports. Resumption is started by the app lifespan, not here: a
        #: constructor must not create tasks on a loop it does not own.
        self.imports = ImportService(self)
        #: Speech → materials (area S2): links recordings/imports to library materials.
        self.kb_speech = create_speech_service(self)
        self.kb_speech.on_finished(self.kb_auto_ingest.material_finished)
        #: Decision 15: an import's "to wiki" choice is kept before the import can finish (X5).
        self.kb_speech.keep_wiki_choices(self.kb_auto_ingest.remember)
        #: ``link_failed`` notifications and their actions (area S3).
        self.kb_link_failures = wire_speech(self.kb, self.kb_speech)
        #: One-time "turn on automatic fixes" offer at the first finished speech material (X2-8, X5).
        self.kb_fixes_offer = wire_fixes_offer(self.kb, self.kb_speech, self.kb_decisions)
        self._close_started = False
        self.native_tasks: dict[str, tuple[asyncio.Task[None], asyncio.Event]] = {}
        self.native_streams: dict[str, NativeStream] = {}
        self.native_closing: set[str] = set()
        self.session_deletions: dict[str, asyncio.Task[None]] = {}
        self.native_shutdown = False
        self.native_settings_lock = asyncio.Lock()
        #: Local Whisper weights are fetched only when the user opts in explicitly.
        self.allow_model_download = os.environ.get("SKAZ_ALLOW_MODEL_DOWNLOAD", "") == "1"
        #: The explicit "prepare this checkpoint" path; separate from the toggle above.
        self.local_models = LocalModelPreparations(config.local_model_cache_dir)
        #: Dictation from the composer (area S3): recognised with the chosen service, never stored.
        self.kb_dictation = Dictation(self)
        #: New settings (area S3): key checks and the problem list over the existing stores.
        self.kb_keys = KeyChecks(self.kb.settings, self.api_key, self.http, self.accounts)
        self.kb_settings_health = SettingsHealth(self, self.kb_keys)
        #: OpenAlex map, areas, read marks and factual signals (0.4.0 B4).
        from .knowledge.areas.service import ExploreAreasService

        self.kb_areas = ExploreAreasService(
            self.kb,
            science=lambda: getattr(self, "kb_science", None),
            decisions=lambda: self.kb_decisions.layer(),
            publication_dates=lambda: getattr(self, "kb_freshness", None),
            repeat_summaries=lambda: getattr(self, "kb_repeats", None),
            freshness_marks=lambda: getattr(self, "kb_maintenance", None),
            explore=lambda: getattr(self, "kb_explore", None),
            # Exact per-area counts from B2 (built below; read at call time).
            new_findings_by_area=lambda: self.kb_explore.new_by_area(),
            # EX2 (X1): "Sort materials" runs on the wiki agent; the hidden OpenAlex label of a topic uses
            # B1's free /topics search (built below; read at call time).
            ingest=self.kb_ingest,
            wiki_jobs=self.kb_wiki.jobs,
            topic_search=lambda: self.kb_science.search_topics,
        )
        #: EX2 (X1): the wiki agent gives each material its topic at the end of its processing.
        self.kb_ingest.topics = self.kb_areas.labeller
        from .knowledge.library.activity import MaterialActivity

        self.kb_material_activity = MaterialActivity(self.kb)

        #: Publication dates, N7-5 library date filter and manual link checks (0.4.0 B5).
        from .knowledge.freshness import build_freshness_service
        self.kb_freshness = build_freshness_service(self)

        #: Science bases (0.4.0 B1): OpenAlex (keyless; optional key in the secret store), arXiv, Crossref.
        #: Consent gate, egress journal before each request, honest limits; B4/B5 read it as ``kb_science``.
        from .knowledge.permissions.science_tools import science_search_tool
        from .knowledge.science import build_science
        self.kb_science = build_science(self)

        #: Funnel runs, novelty, findings (0.4.0 B2) and the one JobStore of every 0.4.0 job. Jobs left
        #: running by the last process pause with ``app_exit``; ``kb_explore.science`` is B1's client.
        from .knowledge.explore import build_explore
        self.kb_jobs, self.kb_explore = build_explore(self)
        self.kb_explore.science = self.kb_science
        self.kb_jobs.recover()
        self._wire_explore_topics()
        self.kb_tools.add((science_search_tool(
            self.kb_science, self.kb_web, self.kb_search_rules, self.kb_chats.run_ref,
            on_results=self.kb_explore.from_chat),))
        self.kb_bb_mcp.register_science_tool(science_search_tool(
            self.kb_science, self.kb_web, self.kb_search_rules, self.kb_bb_mcp.product_ref,
            approval_timeout_s=150, on_results=self.kb_explore.from_chat))

        #: N3 repeats: what a material repeats, and "Check older materials" (0.4.0 B7), on B2's JobStore.
        from .knowledge.repeats.service import RepeatsService

        self.kb_repeats = RepeatsService(
            self.kb,
            areas=self.kb_areas.directory,
            decisions=lambda: self.kb_decisions.layer(),
            jobs=self.kb_jobs,
        )

        #: Weekly check, N1 marks and their actions, check notifications (0.4.0 B6), on B2's JobStore and
        #: funnel (free steps only), B1's client, B4's pinned areas and B5's dates and link answers. B5's link
        #: checks write their marks here. The app lifespan calls ``on_start``; ``close_knowledge`` ``aclose``.
        from .knowledge.maintenance import build_maintenance

        self.kb_maintenance = build_maintenance(
            self.kb,
            jobs=self.kb_jobs,
            science=self.kb_science,
            funnel=self.kb_explore,
            areas=self.kb_areas.directory,
            dates=self.kb_freshness,
            links=self.kb_freshness,
            sources=self.kb_sources,
            ingest=self.kb_ingest,
        )
        from .knowledge.library.work import wire_library_work

        wire_library_work(self)

    def _wire_explore_topics(self) -> None:
        """Topics of Explore and what their two agents may do in a chat."""
        from .knowledge.explore.actions import AgentActions
        from .knowledge.explore.agent_tools import ExploreTools
        from .knowledge.explore.calls import CallStore
        from .knowledge.explore.discuss import chat_engine
        from .knowledge.explore.main_tools import MainTools
        from .knowledge.explore.paper_texts import PaperTexts
        from .knowledge.explore.specialist_copy import SpecialistCopy
        from .knowledge.explore.topics import TopicDesk
        from .knowledge.explore.watching import Watcher
        from .knowledge.mcp.bb_explore import ExploreTurns, own_topic

        self.kb_topics = TopicDesk(self.kb_explore, engine=lambda: chat_engine(self.kb_chats))
        self.kb_watcher = Watcher(self.kb_topics)
        texts = PaperTexts(self.kb_explore)
        calls = CallStore(self.kb.db)
        calls.recover()
        self.kb_calls = AgentActions(
            self.kb_topics, calls,
            SpecialistCopy(self.kb_topics, texts, lambda: self.kb_background_agents), self._remove_material)
        self.kb_explore_turns = ExploreTurns(self.kb_topics, calls)

        def topic_of(chat_id: str) -> str | None:
            return own_topic(self.kb, chat_id)

        mcp = self.kb_bb_mcp
        mcp.register_explore_tools((
            *ExploreTools(self.kb_topics, texts, mcp.product_ref, topic_of).tools(),
            *MainTools(self.kb_calls, mcp.turn_ref, mcp.turn_request, topic_of).tools()))

    async def _remove_material(self, material_id: str) -> None:
        """As the user deletes it in Materials: a running import stops first."""
        await disk_call(self.kb_wiki.check_deletable, material_id)
        await self.kb_speech.release_deleted(material_id)
        await disk_call(self.kb_wiki.delete_material, material_id)

    def _site_is_blocked(self, chat_id: str, url: str) -> bool:
        rules = self.kb_web.current(chat_id) if self.kb_web.current is not None else None
        return rules is not None and covered(link_host(url), rules.never)

    def _wire_web_tools(self) -> None:
        """Keep the two chat registries' run permissions and page snapshots separate."""
        cache = self.config.data_dir / "cache" / "web"
        self.kb_web_reader = WebPageReader(
            self.kb_web.store, self.kb_search_rules, self.kb_chats.run_ref, cache_dir=cache,
        )
        self.kb_bb_web_reader = WebPageReader(
            self.kb_web.store, self.kb_search_rules, self.kb_bb_mcp.turn_ref, cache_dir=cache,
        )
        # An answer that installs a skill or connects an app reads the links it was given.
        setup = self.kb_bb_mcp.setup
        setup.reader = SetupReader(self.kb_extensions.transport, self._site_is_blocked)
        setup.found_by_search = lambda chat_id, url: (
            self.kb_web.store.approved_result(chat_id, url) is not None)
        self.kb_web.always_ask = setup.on
        self.kb_browser: BrowserTools | None = None
        self.kb_bb_browser: BrowserTools | None = None
        self.kb_web_search: WebSearchRunner | None = None
        bridge = self.config.browser_bridge
        if bridge is not None:
            self.kb_browser = BrowserTools(
                bridge, BrowserPolicy(self.kb_web, self.kb_search_rules, self.kb_chats.run_ref),
                self.kb_web_reader,
            )
            self.kb_bb_browser = BrowserTools(
                bridge, BrowserPolicy(self.kb_web, self.kb_search_rules, self.kb_bb_mcp.product_ref,
                                      approval_timeout_s=150),
                self.kb_bb_web_reader,
            )
            self.kb_tools.add(self.kb_browser.tools())
            self.kb_bb_mcp.register_web_tools(*self.kb_bb_browser.tools())
            return

        # Standalone only. A desktop bridge failure must never send queries to a provider.
        legacy_searchers: dict[EngineId, Searcher] = {"codex": CodexSearch(self.codex_connection)}
        if not bb_desktop_mode():
            legacy_searchers["claude_code"] = EngineSearch()
        self.kb_web_search = WebSearchRunner(lambda: self.kb_agents.registry, legacy_searchers)
        self.kb_tools.add((
            web_search_tool(self.kb_web, self.kb_chats.run_ref, self.kb_web_search),
            self.kb_web_reader.tool(),
        ))
        bb_searcher = WebSearchRunner(lambda: self.kb_agents.registry,
                                      {"codex": CodexSearch(self.codex_connection)})
        self.kb_bb_mcp.register_web_tools(
            web_search_tool(self.kb_web, self.kb_bb_mcp.product_ref, bb_searcher, approval_timeout_s=150),
            self.kb_bb_web_reader.tool(),
        )

    def api_key(self, provider: str) -> str | None:
        return self.secrets.get(provider)

    def settings_view(self, stored: StoredSettings | None = None) -> Settings:
        """Sanitised settings for the API: keys reported as presence only, honest verified flags."""
        settings = stored or self.settings_store.load()
        profiles = {
            task: describe(
                task,
                settings.profile(task),
                verification=note(
                    self.db, settings.profile(task).provider, settings.profile(task).model, task
                ),
                asr_kind=(
                    self.catalogs.cached_openrouter_asr_kind(settings.profile(task).model)
                    if task == "asr" and settings.profile(task).provider == "openrouter"
                    else None
                ),
            )
            for task in TASKS
        }
        return Settings(
            used_languages=settings.used_languages,
            native_recording_mode=settings.native_recording_mode,
            translation_target_language=settings.translation_target_language,
            input_device_id=settings.input_device_id,
            capture_system_audio=settings.capture_system_audio,

            provider_has_api_key={
                provider: bool(self.api_key(provider)) for provider in CLOUD_PROVIDERS
            },
            asr=profiles["asr"],
            agent=profiles["agent"],
            notes=profiles["notes"],
            embedding=profiles["embedding"],
            transcript_language=settings.transcript_language,
            output_language=settings.output_language,
            cloud_consent=settings.cloud_consent,
            transcription_provider=settings.transcription_provider,
            local_whisper_model=settings.local_whisper_model,
            openai_transcription_model=settings.openai_transcription_model,
            speaker_separation=settings.speaker_separation,
            transcription_providers=describe_providers(self, settings),
        )

    def mark_verified(self, task: Task, provider: str, model: str, detail: str) -> None:
        from .verifications import record

        record(self.db, provider, model, task, detail)

    async def stop_native(self, session_id: str | None = None) -> None:
        if session_id is None:
            self.native_shutdown = True
            tasks = list(self.native_tasks.values())
        else:
            self.native_closing.add(session_id)
            owner = self.native_tasks.get(session_id)
            tasks = [owner] if owner is not None else []
        for task, _done in tasks:
            task.cancel()
        await asyncio.gather(*(done.wait() for _task, done in tasks))

    def close(self) -> None:
        if self._close_started:
            return
        self._close_started = True
        self.kb_settings_health.close()
        if self.kb_browser is not None:
            self.kb_browser.close()
        if self.kb_bb_browser is not None:
            self.kb_bb_browser.close()
        self.kb_web_reader.close()
        self.kb_bb_web_reader.close()
        self.local_models.close()
        self.kb_decisions.kill_now()
        self.kb.close()
        self.db.close()
