"""Hermes Agent on the ``AgentEngine`` interface over ACP (WIKI-BACKEND-SPEC B2).

SKAZ starts ``hermes acp`` (Agent Client Protocol, JSON-RPC on stdio) with its
own Hermes folder, ``<data_dir>/agents/hermes-home`` as ``HERMES_HOME`` — never
the user's ``~/.hermes``: no memory, skills or keys of the user. Model and
provider are chosen in Hermes (decision 34-UI): ``login`` opens ``hermes model``
for that folder in Terminal; SKAZ never sees keys or sign-ins.

Tool limits (checked 2026-10-15 against hermes-agent.nousresearch.com/docs
user-guide/features/acp, user-guide/managed-scope and the source of
v0.21.5+6627.g4bb9e57; re-read 2026-10-16 in the source of v0.22.1+179.gb51e8b8,
see "Hermes 0.22" below):

* A managed-scope layer (``HERMES_MANAGED_DIR=<data_dir>/agents/hermes-policy``,
  ``config.yaml`` there) pins ``platform_toolsets.acp: [no_mcp]`` (no built-in
  toolsets, no configured MCP servers), ``agent.disabled_toolsets`` (every
  built-in and known plugin toolset), memory off and project skill discovery
  off. Leaf-level merge: the user's model/provider choice in the Hermes folder
  stays theirs, and ``hermes config set`` cannot change pinned keys.
* The SKAZ MCP server is passed per session in ``session/new`` ``mcpServers``.
* Before every prompt SKAZ sends ``/tools`` (answered by Hermes locally, no
  model call) and refuses the run if anything but SKAZ tools is listed.
  Offline check on the installed build: "No tools available." with the policy,
  23 tools without it.
* Permission requests are answered with the reject option — except, while SKAZ's
  own ``session/set_model`` is in flight, Hermes 0.22's confirmation of a guarded
  switch to exactly the model the user picked in SKAZ (decision B18,
  :func:`model_switch_option`).

Hermes 0.22 (source of v0.22.1+179.gb51e8b8, read only — no Hermes was run):
``hermes acp`` is a viewer of a per-``HERMES_HOME`` gateway daemon that owns
sessions, MCP and execution (``acp_adapter/entry.py`` "MCP discovery and
execution belong to the gateway daemon"; ``server.py`` ``HermesACPAgent.__new__``
→ ``gateway_server.GatewayACPAgent``). The client starts the daemon for SKAZ's
folder with its own environment, ``HERMES_MANAGED_DIR`` and ``HERMES_RUNTIME_DIR``
included (``hermes_cli/gateway_client.py`` ``connect_gateway`` →
``gateway_runtime.ensure_gateway_runtime`` → ``gateway_runtime_start.py``
``spawn_unmanaged_gateway``: ``os.environ`` minus ``DAEMON_STRIPPED_ENV``), and
refuses a daemon of another home (``gateway_server.py`` ``_client``:
``profile_mismatch``). The policy still applies: ``session.create`` reads the
config through ``gateway/run.py`` ``_load_gateway_config`` (managed overlay,
``hermes_cli/config_effective.py``) and ``gateway/session_policy.py``
``_resolve_toolsets`` takes ``_get_platform_tools(config, "acp")`` —
``platform_toolsets.acp`` with ``agent.disabled_toolsets`` subtracted last
(``hermes_cli/tools_config.py`` ``_get_platform_tools``); the agent is built with
those toolsets (``gateway/session_execution.py`` ``_build_fresh_agent``). The
MCP servers from ``session/new`` are frozen into the session as
``editor_skaz_<8 hex>`` (``gateway/session_local_mcp.py`` ``_server_names``,
``rebind_editor_mcp``): toolset ``mcp-editor_skaz_<tag>``, tools
``mcp__editor_skaz_<tag>__<tool>``. ``/tools`` is answered by
``acp_adapter/gateway_commands.py`` ``_tools_text`` grouped by toolset (or
``Enabled toolsets: …`` before the session's tools are built);
:func:`tools_listing_allowed` reads both formats and accepts only SKAZ's toolset.
The daemon may outlive the ``hermes acp`` process (it ends itself when idle); SKAZ
stops the one of its own folder when it quits (decision B18, ``hermes_gateway.py``).

History (review B2 #4): Hermes ACP saves every prompted session — the whole
SKAZ prompt: question, transcript, source excerpts — to ``HERMES_HOME/state.db``
and has no setting to turn that off (``acp_adapter/session.py`` ``_persist``;
docs user-guide/features/acp "Session behavior"). Claude Code runs with
``--no-session-persistence`` and Codex ``ephemeral``; for Hermes SKAZ deletes
each run's session from its own folder once the ACP process ended, with the
documented ``hermes sessions delete <id> --yes``. Ids not deleted yet are kept
in ``hermes-sessions.json`` beside the folder and swept (with
``hermes sessions prune --source acp --yes`` for ended leftovers) on the next
start. The user's ``~/.hermes`` is never touched (``HERMES_HOME`` is SKAZ's).
An id is given up after ``MAX_DELETE_ATTEMPTS`` failed deletions or
``HISTORY_TTL_S`` (logged by id only); ``prune`` still removes ended ACP sessions.

Live chat sessions (N6, ``.dev/docs/backlog-2026-10-26/N6-CONTRACT.md`` §2, §8): a chat turn with a
``SessionPlan`` keeps its Hermes session. ``start`` opens it with ``session/new`` and prompts the
instructions plus ``agents.history.seed_prompt`` (Hermes takes instructions in the prompt text, so
they are fixed in the session's first message); ``continue`` opens the chat's session with
``session/load`` in the per-answer ACP process and prompts only the new message. Checked in the
source of v0.22.1+179.gb51e8b8 (read only): ``acp_adapter/gateway_server.py`` ``_resume`` (load and
resume share it) replays the history as ``session/update`` before its reply — SKAZ discards those —,
re-binds a changed editor MCP config (new per-answer URL/token, equal schemas keep the manifest:
``gateway/session_local_mcp.py`` ``prepare_editor_mcp``) and fails a missing session with an error;
the in-process server (0.21) answers ``session/load`` of a missing id with ``null`` while its
``session/resume`` silently opens a NEW session (``acp_adapter/server.py``), so SKAZ uses ``load``
and treats an error or an empty reply as ``session_lost``. A chat session leaves the post-run delete
list once ``SessionBound`` hands it to SKAZ's chat store (``hermes-chat-sessions.json`` lists it);
``delete_session`` removes it with ``hermes sessions delete <id> --yes``, which deletes a local
session's whole compression lineage (``hermes_state_sessions.py`` ``delete_session`` →
``owned_lineage_ids``). The start-up ``prune --source acp --yes`` deletes EVERY ended ACP session
(any filter drops the 90-day cutoff, ``sessions_cmd.py`` ``_cmd_prune_or_archive``) and a chat's
session is ended between answers (the last viewer leaving ends it, ``gateway/session_acp_lifecycle.py``
``end_idle_acp_session``), so the sweep first pins the chat sessions (``hermes sessions pin``: Hermes'
keep flag, set on the whole compression lineage; prune skips pinned sessions and their continuations)
and prunes only when every chat session is pinned or gone — a Hermes without ``pin`` gets no prune.
A session SKAZ gives up deleting is unpinned and leaves the list (``forget_session``).
Hermes' own compression is not reported over ACP (the gateway projects no compaction event and
``usage_update`` carries only ``size``/``used``; the session counters' ``compression_count`` stays in
the gateway), so Hermes never emits ``Compacted``. The prompt reply's usage is the gateway agent's
session-cumulative counters (``acp_adapter/gateway_session_meta.py`` ``turn_usage``): a continued
session reports the difference to its last answer (:func:`turn_usage_delta`).

The user's installation (review C1): a ``HERMES_HOME`` outside ``~/.hermes`` makes
Hermes build its own tool store there and re-point the user's shared launcher at
it. Every invocation therefore also gets ``HERMES_RUNTIME_DIR`` = the user's own
store and runs under :class:`~.hermes_launchers.LauncherWatch` (see that module
for the exact Hermes source lines).

First check (decision B10, revised in X5): before ``HERMES_RUNTIME_DIR`` the first
``hermes acp`` in a new Hermes folder built Hermes' own environment there (~1.5 GB).
On the user's own store nothing is downloaded any more, but SKAZ still never starts
ACP on its own with ``first_run_gate`` (the app's engine) — not for a status check,
models or a run — until the user ran the ``first_check`` task (``install/recipes.py``:
``hermes acp --check`` with SKAZ's folder, under the launcher watch), which leaves
``hermes-checked.json`` beside the folder (an earlier ``hermes-prepared.json`` counts).
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import re
import shutil
import signal
import subprocess
import uuid
from collections import deque
from collections.abc import AsyncIterator, Awaitable, Callable, Coroutine, Iterator, Mapping, Sequence
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

from ...native_io import disk_call
from ...visual_transport041.capabilities import (
    AdapterTransportProbe,
    parse_acp_transport_probe,
    parse_hermes_model_visual,
)
from ...visual_transport041.payloads import (
    NDJSON_MAX_FRAME_BYTES,
    VisualAuthorizationError,
    VisualPayloadTooLargeError,
    build_acp_prompt_blocks,
)
from ..install.system import (
    Captured,
    Located,
    LocateFn,
    Version,
    base_env,
    dotted,
    kill_group,
    locate,
    parse_version,
    profile_locator,
    refuse_sudo,
    run_capture,
)
from ..install.terminal import TerminalLauncher, terminal_progress
from ..permissions.refusals import HERMES_CLARIFY_TIMEOUT_S, HERMES_MCP_TOOL_CALL_S, OUTSIDE, refused
from ..processes import CHILDREN
from .acp_client import METHOD_NOT_FOUND, PROTOCOL_VERSION, AcpClosed, AcpConnection, AcpError
from .engine import (
    HERMES_FALLBACK_POLICY_UNAVAILABLE,
    AgentEvent,
    AgentTurn,
    Completed,
    EngineId,
    EngineStatus,
    Failed,
    FailureKind,
    ModelOption,
    SessionBound,
    SessionDeleteDeferred,
    SessionSupport,
    TextDelta,
    ToolCall,
    ToolResult,
)
from .hermes_gateway import GatewayDaemon, find_gateway
from .hermes_launchers import LauncherTampered, LauncherWatch, launcher_files, user_store
from .history import seed_prompt
from .mcp_access import MCP_SERVER_NAME, MCP_TOOL_PREFIX, NO_TOOL_ACCESS, McpAccessProvider, tool_name
from .registry import FirstRun
from .runtime_mode import bb_desktop_mode
from .transcript import render_prompt
from .usage import hermes_usage

logger = logging.getLogger(__name__)

#: Oldest Hermes build SKAZ verified (ACP session MCP servers, platform_toolsets.acp,
#: agent.disabled_toolsets, managed scope via HERMES_MANAGED_DIR, ``/tools`` in ACP):
#: 0.21.5+6627.g4bb9e57 (run offline); 0.22.1+179.gb51e8b8 checked from its source (gateway ACP,
#: toolset-grouped ``/tools``). Older tags are refused; the per-run ``/tools`` check guards newer ones.
MIN_HERMES_VERSION: Version = (0, 21, 5)
_VERSION = re.compile(r"Hermes Agent v(\d+)\.(\d+)\.(\d+)")
_INSTALL_DIR = re.compile(r"^Install directory:\s*(.+)$", re.MULTILINE)
NOT_INSTALLED = "Hermes Agent is not installed."
#: Commands Hermes may suggest in its own error output that SKAZ offers as the card's Repair action:
#: its repairs only, never anything else a message happens to say.
REPAIR_COMMANDS: frozenset[tuple[str, ...]] = frozenset({("pm", "repair")})
_SUGGESTED = re.compile(r"run\s+`hermes\s+([a-z][a-z -]*?)`", re.I)
#: Decision 11: ``hermes pm repair`` builds a whole dependency environment for SKAZ's Hermes folder
#: (``uv`` into ``installs/<key>/environments``, ~1 GB, with its own ``cache/uv``). It is never part of
#: a status check — only the Repair action the user starts (``install/recipes.py`` ``HERMES_REPAIR``).
REPAIR_NOTE = ("Hermes Agent has to set up its dependencies for SKAZ's own Hermes folder once (a download "
               "that can take a few minutes). Press Repair to start it.")
#: Left by a ``hermes pm repair`` that did not finish (``hermes_cli/_early_recovery.py``
#: ``recover_if_needed``): while it exists Hermes restarts the whole repair at the boot of ANY command,
#: ``--version`` included, so SKAZ starts no Hermes command for its folder then.
_REPAIR_UNFINISHED = "installs/*/.repair-incomplete"
UNREADABLE_NOTE = ("Hermes Agent started but didn't say its version. Check it again; if that keeps "
                   "happening, open the logs.")
RUN_FAIL_NOTE = "SKAZ couldn't start Hermes Agent. Check it again; if that keeps happening, reinstall it."
NO_PROVIDER = "Choose a model and provider for Hermes in its setup (opened from SKAZ)."
SETUP_AUTH_METHOD = "hermes-setup"
NO_TOOLS_LISTING = "No tools available."
_ENABLED_TOOLSETS = "Enabled toolsets:"
#: Hermes 0.22 registers an ACP client's MCP server as ``editor_<name>_<8 hex>`` (one per session).
_EDITOR_TOOLSET = re.compile(rf"mcp-editor_{MCP_SERVER_NAME}_(?P<tag>[0-9a-f]{{8}})")
_EDITOR_TOOL = re.compile(rf"mcp__editor_{MCP_SERVER_NAME}_[0-9a-f]{{8}}__(?P<tool>.+)")
SETUP_NAME = "hermes-setup"
SETUP_TITLE = "SKAZ opened the Hermes model setup for SKAZ's own Hermes folder."
LIMITS_NOT_APPLIED = "Hermes did not apply SKAZ's tool limits, so SKAZ stopped the run. Update Hermes."
CHECKED_FILE = "hermes-checked.json"
#: Left by SKAZ versions that called the first check "preparing the environment".
LEGACY_PREPARED_FILE = "hermes-prepared.json"
#: Session ids SKAZ created in its Hermes folder and has not deleted yet.
HISTORY_FILE = "hermes-sessions.json"
#: N6: live chat sessions SKAZ's chat store holds (deleted only by ``delete_session``), each with the
#: session-cumulative usage of its last answer.
CHAT_SESSIONS_FILE = "hermes-chat-sessions.json"
#: The one working folder of every live chat session: a stable ``cwd`` (Hermes 0.22 moves a session
#: whose folder changed, ``gateway_server.py`` ``_moved``).
CHAT_DIR = "chat"
#: N6: one Hermes session per chat, continued with ``session/load``; Hermes ACP has no revert.
HERMES_SESSIONS = SessionSupport(live=True, revert=False)
SESSION_LOST = "Hermes couldn't continue this chat's conversation."
#: The prompt reply's usage fields (``acp_adapter/gateway_session_meta.py`` ``turn_usage``).
USAGE_FIELDS = ("inputTokens", "outputTokens", "totalTokens", "thoughtTokens", "cachedReadTokens",
                "cachedWriteTokens")
#: Hermes 0.22's notice that a session's editor MCP tools were re-frozen (``gateway_server.py``
#: ``_tools_changed_notice``), sent as agent text; never part of an answer or a ``/tools`` listing.
_TOOLS_CHANGED = re.compile(r"Editor MCP tools changed \(servers: [^)]*\); "
                            r"the new tool list applies from the next turn\.\n?")
#: Review Low: an id Hermes refuses to delete this many times (one try per run end / app start) is
#: given up, and so is one older than the TTL — never retried on every start forever.
MAX_DELETE_ATTEMPTS = 5
HISTORY_TTL_S = 30 * 24 * 3600
#: Shown while the first check runs.
CHECKING_NOTE = "SKAZ is checking that Hermes Agent runs with SKAZ's own Hermes folder."
#: The reason while the check hasn't run: SKAZ starts nothing until the user asks.
FIRST_CHECK = ("SKAZ checks once that Hermes Agent runs with SKAZ's own Hermes folder before first use. "
               "Press Check when you're ready.")
#: The card's note before the check (what it does and doesn't do).
FIRST_CHECK_NOTE = ("The check starts Hermes once with SKAZ's own Hermes folder, on the Hermes you "
                    "installed. Your ~/.hermes stays untouched. Nothing starts until you press Check.")
#: Every toolset Hermes ships (core + platform + known plugin toolsets), all disabled for SKAZ.
#: 0.22 added bot_room … yuanbao (``toolsets.py`` TOOLSETS of v0.22.1+179.gb51e8b8).
DISABLED_TOOLSETS = (
    "a2a", "bot_room", "browser", "catalog", "clarify", "code_execution", "coding", "computer_use",
    "connections", "context_engine", "cronjob", "debugging", "delegation", "desktop_ui", "discord",
    "discord_admin", "feishu_doc", "feishu_drive", "file", "homeassistant", "image_gen", "kanban", "memory",
    "messaging", "moa", "onboarding", "project", "search", "session_search", "skills", "spotify", "terminal",
    "todo", "tts", "video", "video_gen", "vision", "web", "x_search", "youtube", "yuanbao",
)
HERMES_POLICY: dict[str, Any] = {
    "platform_toolsets": {"acp": ["no_mcp"]},
    # ``coding_context: focus`` would swap ``platform_toolsets.acp`` for the coding toolsets in a code
    # folder (0.22 ``gateway/session_policy.py:310-312, 433``); SKAZ's sessions never take that posture.
    "agent": {"disabled_toolsets": list(DISABLED_TOOLSETS), "coding_context": "off",
              # An agent's question waits for the user without a limit (Q-A2).
              "clarify_timeout": HERMES_CLARIFY_TIMEOUT_S},
    # A SKAZ wiki tool waits for the user's Allow / Deny (P3); see ``permissions/refusals.py``.
    "timeouts": {"mcp": {"tool_call": HERMES_MCP_TOOL_CALL_S}},
    "memory": {"memory_enabled": False, "user_profile_enabled": False},
    "skills": {"project_discovery": False, "external_dirs": []},
    # Hermes compacts by itself from half of a large window on. SKAZ does it at 80%, between answers.
    "compression": {"threshold": 0.8},
}


def suggested_repair(stderr: str) -> tuple[str, ...] | None:
    """The repair command Hermes asks for in its error output, if it is one SKAZ may run by itself."""
    for match in _SUGGESTED.finditer(stderr):
        command = tuple(match.group(1).split())
        if command in REPAIR_COMMANDS:
            return command
    return None


def parse_hermes_version(text: str) -> Version | None:
    return parse_version(text, _VERSION)


def install_dir_of(version_output: str) -> Path | None:
    """``hermes --version`` prints ``Install directory: <path>`` (source installs)."""
    match = _INSTALL_DIR.search(version_output)
    return Path(match[1].strip()) if match else None


def user_hermes_home(home: Path | None = None) -> Path:
    return (home or Path.home()) / ".hermes"


def ensure_private_home(path: Path, *, home: Path | None = None) -> Path:
    """SKAZ's Hermes folder must never be (or be inside) the user's ``~/.hermes``."""
    resolved = path.expanduser().resolve()
    user = user_hermes_home(home).resolve()
    if resolved == user or user in resolved.parents:
        raise ValueError("SKAZ must not use your own Hermes folder (~/.hermes).")
    return resolved


def _skaz_toolset_tag(toolset: str) -> str | None:
    """Hermes 0.22: the per-session tag of SKAZ's MCP toolset (``mcp-editor_skaz_<tag>``), else ``None``."""
    match = _EDITOR_TOOLSET.fullmatch(toolset)
    return match["tag"] if match else None


def _skaz_toolset_line(toolset: str, tools: str) -> bool:
    """``mcp-editor_skaz_<tag>: mcp__editor_skaz_<tag>__a, …`` — SKAZ's toolset holding only its own tools."""
    tag = _skaz_toolset_tag(toolset)
    if tag is None:
        return False
    prefix = f"mcp__editor_{MCP_SERVER_NAME}_{tag}__"
    names = [name.strip() for name in tools.split(",")]
    return all(name.startswith(prefix) and len(name) > len(prefix) for name in names)


def tools_listing_allowed(listing: str) -> bool:
    """``/tools`` output lists only SKAZ MCP tools (or none at all).

    Hermes 0.21 (in-process ACP, ``acp_adapter/commands.py``): ``Available tools (N):`` then one
    ``  <tool>: <description>`` line per tool, tools named ``mcp__skaz__<tool>``.
    Hermes 0.22 (gateway ACP, ``acp_adapter/gateway_commands.py`` ``_tools_text``): the same header
    then ``  <toolset>: <tool>, <tool>`` per toolset, or ``Enabled toolsets: <a>, <b>`` while the
    session's tools are not built yet; SKAZ's server is the only acceptable toolset there.
    """
    text = listing.strip()
    if text == NO_TOOLS_LISTING:
        return True
    if text.startswith(_ENABLED_TOOLSETS):
        toolsets = [name.strip() for name in text[len(_ENABLED_TOOLSETS):].split(",")]
        return all(_skaz_toolset_tag(name) is not None for name in toolsets)
    lines = text.splitlines()
    if not lines or not lines[0].startswith("Available tools"):
        return False
    for line in lines[1:]:
        if not line.strip():
            continue
        key, _sep, rest = line.strip().partition(":")
        key = key.strip()
        if key.startswith(MCP_TOOL_PREFIX):
            continue  # 0.21: one SKAZ tool and its description
        if not _skaz_toolset_line(key, rest):
            return False
    return True


def hermes_tool_name(qualified: str) -> str:
    """The SKAZ tool behind a Hermes tool name: ``mcp__skaz__search`` (0.21) and
    ``mcp__editor_skaz_<tag>__search`` (0.22, ``gateway/session_local_mcp.py`` ``_server_names``)
    both become ``search``; anything else is returned unchanged."""
    match = _EDITOR_TOOL.fullmatch(qualified)
    return match["tool"] if match else tool_name(qualified)


def classify_error(text: str) -> tuple[FailureKind, str]:
    lowered = text.lower()
    if any(mark in lowered for mark in ("not connected to any ai provider", "no llm provider", "hermes model",
                                        "hermes auth", "api key", "401", "unauthorized", "re-authenticate")):
        return "auth", "Hermes has no working model provider. Open the Hermes setup from SKAZ and choose one."
    if any(mark in lowered for mark in ("429", "rate limit", "rate-limit", "quota", "usage limit")):
        return "limit", "The Hermes model provider says the usage limit is reached."
    if any(mark in lowered for mark in ("connection", "network", "timed out", "unreachable", "resolve host")):
        return "network", "Hermes couldn't reach its model provider. Check the internet connection."
    return "other", "Hermes could not finish the answer."


def _chunk_text(update: Mapping[str, Any]) -> str:
    content = update.get("content")
    if isinstance(content, dict) and content.get("type") == "text":
        return str(content.get("text") or "")
    return ""


def _tool_output(update: Mapping[str, Any]) -> str:
    parts: list[str] = []
    for item in update.get("content") or []:
        if isinstance(item, dict):
            inner = item.get("content")
            if isinstance(inner, dict) and inner.get("type") == "text":
                parts.append(str(inner.get("text") or ""))
    if parts:
        return "\n".join(parts)
    raw = update.get("rawOutput")
    return raw if isinstance(raw, str) else (json.dumps(raw, ensure_ascii=False) if raw is not None else "")


def hermes_prompt(turn: AgentTurn) -> str:
    """The text SKAZ prompts Hermes with (Hermes takes the instructions in the prompt text).

    Stateless (``session is None``): today's ``render_prompt``. A new live session (``start``): the
    instructions, then ``agents.history.seed_prompt`` — the one seed serializer (decision 13). A
    continued session: only the new message; the session holds the rest. Text starting with ``/``
    would run a Hermes command (/reset, /model); a request never is one.
    """
    plan = turn.session
    if plan is None:
        prompt = render_prompt(turn, include_instructions=True, include_schema=True)
    else:
        last = turn.messages[-1] if turn.messages else None
        if last is None or last.role != "user" or not last.content.strip():
            raise ValueError("A turn must end with a user message.")
        parts: list[str] = []
        if plan.mode == "start" and turn.instructions.strip():
            parts.append(f"Instructions from SKAZ:\n{turn.instructions.strip()}")
        if turn.response_schema is not None:
            parts.append("Reply with a single JSON value that matches this JSON Schema, and nothing else:\n"
                         + json.dumps(turn.response_schema, ensure_ascii=False, sort_keys=True))
        if plan.mode == "start":
            seed = seed_prompt(turn.messages, turn.history_summary)
            parts.append(seed if len(turn.messages) > 1 or not parts else f"Current user message:\n{seed}")
        else:
            parts.append(f"Current user message:\n{last.content}" if parts else last.content)
        prompt = "\n\n".join(parts)
    if prompt.lstrip().startswith("/"):
        prompt = f"Current request:\n{prompt}"
    return prompt


def turn_usage_delta(usage: Mapping[str, Any], before: Mapping[str, Any] | None) -> dict[str, Any]:
    """This answer's share of a live session's cumulative usage.

    Hermes 0.22 reports the gateway agent's session counters, which keep growing while the gateway
    keeps that agent (``gateway/session_usage.py``). ``before`` is what the session's previous answer
    reported under the same gateway process; when any counter went down the agent was rebuilt
    (counters start at zero again) and the reply already is this answer's own usage.
    """
    if not before:
        return dict(usage)
    shared = [key for key in USAGE_FIELDS
              if isinstance(usage.get(key), int) and isinstance(before.get(key), int)]
    if not shared or any(int(usage[key]) < int(before[key]) for key in shared):
        return dict(usage)
    return {**usage, **{key: int(usage[key]) - int(before[key]) for key in shared}}


@dataclass
class _ActiveRun:
    process: asyncio.subprocess.Process | None = None
    connection: AcpConnection | None = None
    session_id: str | None = None
    #: The session goes to the post-run delete (stateless runs; a new chat session until handed over).
    forget: bool = False
    #: The request was handed to Hermes (``session/prompt``): a failure after it may have been paid.
    prompted: bool = False
    disabled_fallbacks: tuple[str, ...] = ()
    cancel: asyncio.Event = field(default_factory=asyncio.Event)
    requests: _Requests = field(default_factory=lambda: _Requests())


class _Refused(Exception):
    def __init__(self, failure: Failed) -> None:
        super().__init__(failure.message)
        self.failure = failure


_FALLBACK_POLICY_META = "skazFallbackDenyV1"
_FALLBACK_SETUP_META = "skazFallbackDenyV2"
_FALLBACK_POLICY_OPTION = "skaz-fallback-deny-v2"
_FALLBACK_POLICY_MESSAGE = (
    "This version of Hermes can’t exclude disabled providers. Your request wasn’t sent."
)


def _fallback_policy_failure(run_id: str) -> Failed:
    return Failed(run_id, "incompatible", _FALLBACK_POLICY_MESSAGE, unsent=True, permanent=True,
                  code=HERMES_FALLBACK_POLICY_UNAVAILABLE)


def _policy_meta(response: Mapping[str, Any] | None) -> object:
    meta = (response or {}).get("_meta")
    return meta.get(_FALLBACK_POLICY_META) if isinstance(meta, Mapping) else None


#: Hermes 0.22's confirmation of a guarded model switch (``acp_adapter/gateway_server.py``
#: ``_model_confirmer``): tool call ``model-confirm-<12 hex>``, kind ``other``, ``rawInput`` the
#: switch's resolved target, option ``allow_once`` ("Switch anyway").
_MODEL_CONFIRM = re.compile(r"model-confirm-[0-9a-f]{12}")


def _reject(params: Mapping[str, Any]) -> dict[str, Any]:
    options = params.get("options") or []
    for kind in ("reject_once", "reject_always"):
        for option in options:
            if isinstance(option, dict) and option.get("kind") == kind and option.get("optionId"):
                return {"outcome": {"outcome": "selected", "optionId": option["optionId"]}}
    return {"outcome": {"outcome": "cancelled"}}


def model_switch_option(params: Mapping[str, Any], session_id: str, model_id: str) -> str | None:
    """The ``allow_once`` option of Hermes' confirmation of switching ``session_id`` to exactly
    ``model_id`` (decision B18), else None.

    The target is ``rawInput`` ``{model, provider, guards}`` — what ``switch_model`` resolved from
    SKAZ's ``provider:model`` id (``gateway/session_mutation_model.py`` ``_selection_guard_refusal``:
    ``target_model``/``target_provider``); SKAZ's id is ``encode_model_choice(provider, model)``
    (``acp_adapter/model_catalog.py``). Anything else in the request makes it not this one.
    """
    if params.get("sessionId") != session_id:
        return None
    call = params.get("toolCall")
    if not isinstance(call, dict) or call.get("kind") != "other":
        return None
    if not isinstance(call.get("toolCallId"), str) or not _MODEL_CONFIRM.fullmatch(call["toolCallId"]):
        return None
    target = call.get("rawInput")
    if not isinstance(target, dict) or not set(target) <= {"model", "provider", "guards"}:
        return None
    model, provider = target.get("model"), target.get("provider")
    if not (isinstance(model, str) and isinstance(provider, str) and model.strip() and provider.strip()):
        return None
    if f"{provider.strip().lower()}:{model.strip()}" != model_id:
        return None
    for option in params.get("options") or []:
        if isinstance(option, dict) and option.get("kind") == "allow_once" and option.get("optionId"):
            return str(option["optionId"])
    return None


class _Requests:
    """Answers Hermes' own requests on one ACP connection.

    File/terminal access is not offered at all. Permission prompts are rejected — all but one
    (decision B18): while SKAZ's own ``session/set_model`` is in flight, Hermes 0.22's
    confirmation of a guarded switch to exactly the model the user picked in SKAZ is approved.
    """

    def __init__(self) -> None:
        self._switch: tuple[str, str] | None = None

    @contextlib.contextmanager
    def switching(self, session_id: str, model_id: str) -> Iterator[None]:
        self._switch = (session_id, model_id)
        try:
            yield
        finally:
            self._switch = None

    async def __call__(self, method: str, params: Mapping[str, Any]) -> dict[str, Any]:
        if method == "session/request_permission":
            if self._switch is not None:
                option = model_switch_option(params, *self._switch)
                if option is not None:
                    return {"outcome": {"outcome": "selected", "optionId": option}}
            refused("hermes", "permission")
            return _reject(params)
        refused("hermes", method)
        raise AcpError(METHOD_NOT_FOUND, OUTSIDE)


class HermesEngine:
    def __init__(self, data_dir: Path, *, mcp: McpAccessProvider | None = None,
                 locate_cli: LocateFn | None = None, launcher: TerminalLauncher | None = None,
                 user_home: Path | None = None, start_timeout_s: float = 180.0,
                 status_timeout_s: float = 20.0, interrupt_grace_s: float = 5.0,
                 first_run_gate: bool = False,
                 refuse_route: Callable[[str | None], str | None] | None = None,
                 native_account: Callable[[str | None], Awaitable[str | None]] | None = None,
                 disabled_fallbacks: Callable[[], tuple[str, ...]] | None = None) -> None:
        root = data_dir / "agents"
        self.agents_dir = root
        self.private_home = ensure_private_home(root / "hermes-home", home=user_home)
        self.checked_marker = root / CHECKED_FILE
        self.history_file = root / HISTORY_FILE
        self.chat_sessions_file = root / CHAT_SESSIONS_FILE
        self._gate = first_run_gate
        self.policy_dir = root / "hermes-policy"
        self.runs_dir = root / "hermes-runs"
        self.mcp = mcp
        self._refuse_route = refuse_route
        self._native_account = native_account
        self._disabled_fallbacks = disabled_fallbacks
        self._fallback_locator = locate_cli or profile_locator(data_dir, locate)
        self.private_binary = data_dir.parent / "bb-provider-tools" / "bin" / "hermes"
        self.account_routes = self.policy_dir / "accounts.json"
        self._launcher = launcher or TerminalLauncher(root / "launch")
        self._user_home = user_home
        self._start_timeout = start_timeout_s
        self._status_timeout = status_timeout_s
        self._grace = interrupt_grace_s
        self._runs: dict[str, _ActiveRun] = {}
        #: Readable versions only: a failed read is asked again every time (it may be repaired meanwhile).
        self._checked: dict[tuple[str, float], tuple[Version | None, Path | None]] = {}
        #: The repair Hermes suggested at the last unreadable version, if SKAZ may offer it.
        self._repair: tuple[str, ...] | None = None
        self.current_model: str | None = None
        self._transport_probe: AdapterTransportProbe | None = None
        self._history_tasks: set[asyncio.Task[None]] = set()
        self._swept = False
        self._gateway: GatewayDaemon | None = None

    @property
    def id(self) -> EngineId:
        return "hermes"

    @property
    def home(self) -> Path:
        """All versions of the CLI use the current SKAZ profile."""
        return self.private_home

    @property
    def sessions(self) -> SessionSupport:
        return HERMES_SESSIONS

    async def delete_session(self, session_id: str) -> None:
        """N6: delete a chat's live session from SKAZ's Hermes folder (``hermes sessions delete <id>
        --yes``); "No session '<id>'" means it is already gone. Raises when Hermes kept it (a running
        turn, a lost turn to discard, Hermes missing): the caller retries later."""
        located = self._locate("hermes")
        if located is None:
            raise SessionDeleteDeferred(NOT_INSTALLED)
        if self.repair_unfinished():
            raise SessionDeleteDeferred(REPAIR_NOTE)  # any Hermes command would restart the repair
        code, out = await disk_call(self._cli, located, "sessions", "delete", session_id, "--yes")
        if code != 0 and f"No session '{session_id}'" not in out:
            raise RuntimeError(f"Hermes did not delete the session (exit {code}).")
        self._release_chat(session_id)
        if session_id in self.pending_history():
            self._write_history([item for item in self.pending_history() if item != session_id])

    async def forget_session(self, session_id: str) -> None:
        """SKAZ gave the session up (its deletion kept failing): it leaves SKAZ's lists here and loses
        the keep flag the start-up sweep gave it (best effort), so a later ``prune`` can take it once it
        has ended."""
        located = self._locate("hermes")
        if located is not None and not self.repair_unfinished():
            with contextlib.suppress(OSError, subprocess.SubprocessError, LauncherTampered):
                await disk_call(self._cli, located, "sessions", "unpin", session_id)
        self._release_chat(session_id)
        if session_id in self.pending_history():
            self._write_history([item for item in self.pending_history() if item != session_id])

    # -- folder and environment ----------------------------------------------

    def _locate(self, name: str) -> Located | None:
        """Use this profile's private installation first, in the same order as the desktop."""
        binary = self.private_binary
        if (not bb_desktop_mode() and name == "hermes" and binary.is_file()
                and binary.resolve().is_relative_to(binary.parents[1].resolve())):
            return Located(binary, os.pathsep.join((str(binary.parent), "/usr/bin", "/bin")))
        return self._fallback_locator(name)

    def _validate_profile(self) -> None:
        paths = (self.agents_dir, self.home, self.policy_dir, self.account_routes,
                 self.policy_dir / "config.yaml", self.policy_dir / "config.tmp",
                 self.home / "auth.json", self.home / ".env", self.home / "config.yaml")
        if self.home != self.agents_dir.resolve() / "hermes-home" or any(p.is_symlink() for p in paths):
            raise ValueError("Unexpected Hermes profile.")

    def prepare(self) -> None:
        """Create the private Hermes folder and (re)write the pinned SKAZ policy."""
        self._validate_profile()
        self.home.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.policy_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        target = self.policy_dir / "config.yaml"
        temporary = target.with_suffix(".tmp")
        # JSON is valid YAML; no YAML writer is needed.
        policy = HERMES_POLICY.copy()
        if self.account_routes.is_file():
            routes = json.loads(self.account_routes.read_text(encoding="utf-8"))
            # An assignment allows the user to choose a provider. It does not authorize
            # redirecting a failed request to it, including older SKAZ fallback lists.
            if "model" in routes:
                policy["model"] = routes["model"]
            policy.update(fallback_providers=[], fallback_model=None)
        temporary.write_text(json.dumps(policy, indent=2) + "\n", encoding="utf-8")
        os.replace(temporary, target)

    def checked(self) -> bool:
        """The user's ``first_check`` passed (or an earlier SKAZ's ``prepare``); SKAZ may start Hermes."""
        return (not self._gate or self.checked_marker.is_file()
                or (self.agents_dir / LEGACY_PREPARED_FILE).is_file())

    def first_run(self) -> FirstRun:
        return FirstRun(self.checked(), needed=self._gate and self.set_up() and not self.checked(),
                        note=FIRST_CHECK_NOTE)

    def mark_checked(self) -> None:
        self.checked_marker.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        temporary = self.checked_marker.with_suffix(".tmp")
        temporary.write_text(json.dumps({"checked": True}) + "\n", encoding="utf-8")
        os.replace(temporary, self.checked_marker)

    def set_up(self) -> bool:
        """``hermes model`` has written a configuration into SKAZ's Hermes folder (contents are not read)."""
        return (self.account_routes.is_file() or (self.home / "config.yaml").is_file()
                or (self.home / ".env").is_file())

    def repair_unfinished(self) -> bool:
        """A repair of SKAZ's Hermes folder was stopped midway: any Hermes command would redo it."""
        return any(self.home.glob(_REPAIR_UNFINISHED))

    def environment(self, located: Located) -> dict[str, str]:
        self._validate_profile()
        env = base_env(located.path, self._user_home)
        env["HERMES_HOME"] = str(ensure_private_home(self.private_home, home=self._user_home))
        env["HERMES_MANAGED_DIR"] = str(self.policy_dir)
        env["HERMES_RUNTIME_DIR"] = str(self.runtime_dir(located))
        return env

    def runtime_dir(self, located: Located) -> Path:
        """The tool store the user's own ``hermes`` runs on (never one in SKAZ's folder)."""
        return user_store(located.binary, self._user_home or Path.home())

    def watch(self, located: Located, *, strict: bool = True) -> LauncherWatch:
        """Snapshot of the user's Hermes launchers; ``LauncherTampered`` if one already points into SKAZ."""
        home = self._user_home or Path.home()
        system = () if self._user_home is not None else (Path("/usr/local/bin"),)
        watch = LauncherWatch(launcher_files(located.binary, home, system_bins=system),
                              skaz_dirs=[self.agents_dir], stores=[self.home / "tools"], strict=strict)
        if strict:
            watch.refuse_if_tainted()
        return watch

    # -- status ---------------------------------------------------------------

    def reset_cache(self) -> None:
        """Forget the remembered version (the launcher script does not change on ``hermes update``)."""
        self._checked.clear()

    @staticmethod
    def _key(located: Located) -> tuple[str, float]:
        try:
            stamp = located.binary.stat().st_mtime
        except OSError:
            stamp = 0.0
        return (str(located.binary), stamp)

    async def _version(self, located: Located) -> tuple[Version | None, Path | None]:
        key = self._key(located)
        if self.repair_unfinished():
            self._repair = ("pm", "repair")
            return None, None
        if key not in self._checked:
            self.prepare()
            watch = self.watch(located)
            try:
                out = await run_capture([str(located.binary), "--version"], env=self.environment(located),
                                        timeout=self._status_timeout)
            finally:
                watch.check()
            version = parse_hermes_version(out.stdout)
            if version is None:
                # Never remembered: the next status asks again. The output says why, without secrets
                # (``--version`` prints none); it is cut short for the log.
                self._repair = suggested_repair(out.stderr)
                logger.warning("Hermes '--version' (exit %s) wasn't understood: stdout=%r stderr=%r",
                               out.returncode, out.stdout[:300], out.stderr[:300])
                return None, None
            self._repair = None
            self._checked[key] = (version, install_dir_of(out.stdout))
        return self._checked[key]

    async def install_dir(self) -> Path | None:
        located = self._locate("hermes")
        if located is None:
            return None
        return (await self._version(located))[1]

    async def status(self) -> EngineStatus:
        located = self._locate("hermes")
        if located is None:
            return EngineStatus("hermes", installed=False, reason=NOT_INSTALLED)
        try:
            # A status check only asks the version (decision 11): when Hermes says it must be repaired
            # for SKAZ's folder (``run `hermes pm repair```), the card offers Repair; never run here.
            version, _ = await self._version(located)
        except LauncherTampered as error:
            return EngineStatus("hermes", installed=True, incompatible=True, reason=str(error))
        except (OSError, TimeoutError):
            return EngineStatus("hermes", installed=True, reason=RUN_FAIL_NOTE)
        if version is None:
            # Not "outdated": an update can't fix a launcher that doesn't start (and Hermes refuses to
            # "update" a newer build), so the action is the repair Hermes named, or a new check.
            if self._repair is not None:
                return EngineStatus("hermes", installed=True, repairable=True, reason=REPAIR_NOTE)
            return EngineStatus("hermes", installed=True, reason=UNREADABLE_NOTE)
        shown = dotted(version)
        if version < MIN_HERMES_VERSION:
            return EngineStatus("hermes", installed=True, version=shown, incompatible=True,
                                reason=(f"Hermes Agent {shown} is outdated — version "
                                        f"{dotted(MIN_HERMES_VERSION)} or newer is required. Update it."))
        if not self.set_up():
            # Never start Hermes for a folder nobody set up: the first ``hermes acp`` in a new
            # HERMES_HOME is never started before it is set up; the user starts that from "Set up".
            return EngineStatus("hermes", installed=True, version=shown, reason=NO_PROVIDER)
        if not self.checked():
            return EngineStatus("hermes", installed=True, version=shown, reason=FIRST_CHECK)
        self._sweep_once()
        try:
            async with self._acp(located, self.runs_dir / "status") as (_connection, initialized):
                self._transport_probe = parse_acp_transport_probe("hermes", initialized)
                methods = initialized.get("authMethods") or []
        except _Refused as refused:
            incompatible = refused.failure.kind == "incompatible"
            # A start failure that is not about the version: no version shown, so the action is "check".
            return EngineStatus("hermes", installed=True, version=shown if incompatible else None,
                                incompatible=incompatible, reason=refused.failure.message)
        configured = any(isinstance(method, dict) and method.get("id") not in (None, SETUP_AUTH_METHOD)
                         for method in methods)
        return EngineStatus("hermes", installed=True, version=shown, signed_in=configured,
                            reason=None if configured else NO_PROVIDER)

    async def probe_visual_transport(self) -> AdapterTransportProbe:
        """Return ACP ``promptCapabilities.image`` from the latest or fresh ``initialize`` handshake."""
        if self._transport_probe is not None:
            return self._transport_probe
        located = self._locate("hermes")
        if located is None or not self.set_up() or not self.checked():
            return AdapterTransportProbe(
                engine="hermes",
                transport_supports_image=False,
                reason="Hermes Agent is not ready.",
            )
        work = self.runs_dir / f"vprobe-{uuid.uuid4().hex}"
        try:
            async with self._acp(located, work) as (_connection, initialized):
                self._transport_probe = parse_acp_transport_probe("hermes", initialized)
                return self._transport_probe
        except (_Refused, AcpError, AcpClosed, TimeoutError, LauncherTampered, OSError):
            return AdapterTransportProbe(
                engine="hermes",
                transport_supports_image=False,
                reason="SKAZ couldn't verify Hermes ACP image capability.",
            )
        finally:
            shutil.rmtree(work, ignore_errors=True)

    async def models(self) -> Sequence[ModelOption]:
        """What is set up in SKAZ's Hermes folder; empty until a provider is chosen there."""
        located = self._locate("hermes")
        if located is None or not self.set_up() or not self.checked():
            return ()
        work = self.runs_dir / f"models-{uuid.uuid4().hex}"
        session_id = ""
        try:
            async with self._acp(located, work) as (connection, initialized):
                self._transport_probe = parse_acp_transport_probe("hermes", initialized)
                session = await connection.request("session/new", {"cwd": str(work), "mcpServers": []},
                                                   timeout=self._start_timeout)
                # Hermes 0.22 keeps a session from ``session/new`` on (not only once prompted).
                session_id = str(session.get("sessionId") or "")
                if session_id:
                    self._remember(session_id)
        except (_Refused, AcpError, AcpClosed, TimeoutError, LauncherTampered):
            return ()
        finally:
            shutil.rmtree(work, ignore_errors=True)
            if session_id:  # the ACP process has ended here
                self._in_background(self._forget([session_id]))
        state = session.get("models") or {}
        current = state.get("currentModelId")
        self.current_model = current if isinstance(current, str) else None
        options: list[ModelOption] = []
        for m in state.get("availableModels") or []:
            if not isinstance(m, dict) or not m.get("modelId"):
                continue
            visual = parse_hermes_model_visual(m)
            options.append(
                ModelOption(
                    str(m["modelId"]),
                    str(m.get("name") or m["modelId"]),
                    input_modalities=visual.input_modalities,
                    supports_image=visual.supports_image,
                )
            )
        options.sort(key=lambda option: option.id != self.current_model)
        return tuple(options)

    async def login(self) -> None:
        """Open ``hermes model`` for SKAZ's Hermes folder in Terminal (provider, keys, sign-in)."""
        located = self._locate("hermes")
        if located is None:
            raise FileNotFoundError(NOT_INSTALLED)
        self.prepare()
        self.watch(located)  # never open it on a launcher that already points into SKAZ's folder
        env = self.environment(located)
        shown = {key: env[key] for key in ("PATH", "HERMES_HOME", "HERMES_MANAGED_DIR", "HERMES_RUNTIME_DIR")}
        await self._launcher.open(SETUP_NAME, SETUP_TITLE, [str(located.binary), "model"], shown,
                                  agent="Hermes")

    def login_progress(self) -> Literal["waiting", "done", "failed"] | None:
        """The setup window SKAZ opened: still open, finished, or stopped (``None``: never opened)."""
        return terminal_progress(self._launcher, SETUP_NAME)

    # -- short Hermes commands for SKAZ's folder (providers, K1/K3) ------------------

    async def cli(self, *args: str, timeout: float | None = None, stdin: bytes | None = None) -> Captured:
        """A short, watched command in SKAZ's folder. Shared keys go only to auth add's stdin."""
        located = self._locate("hermes")
        if located is None:
            raise FileNotFoundError(NOT_INSTALLED)
        if self.repair_unfinished():
            return Captured(1, "", REPAIR_NOTE)
        if args[:2] != ("auth", "list"):
            self.prepare()
        elif not self.home.is_dir():
            self._validate_profile()
            self.home.mkdir(mode=0o700, parents=True, exist_ok=True)
        watch = self.watch(located)
        try:
            return await run_capture([str(located.binary), *args], env=self.environment(located),
                                     cwd=self.home, timeout=timeout or self._status_timeout, stdin=stdin)
        finally:
            watch.check()

    async def open_terminal(self, name: str, title: str, commands: Sequence[Sequence[str]], *,
                            close_on_success: bool = True, done_note: str | None = None) -> None:
        """Hermes commands for SKAZ's folder in Terminal (the user answers Hermes there; SKAZ sees
        nothing)."""
        located = self._locate("hermes")
        if located is None:
            raise FileNotFoundError(NOT_INSTALLED)
        self.prepare()
        self.watch(located)  # never on a launcher that already points into SKAZ's folder
        env = self.environment(located)
        shown = {key: env[key] for key in ("PATH", "HERMES_HOME", "HERMES_MANAGED_DIR", "HERMES_RUNTIME_DIR")}
        steps = [[str(located.binary), *argv] for argv in commands]
        await self._launcher.open_steps(name, title, steps, shown, agent="Hermes",
                                        close_on_success=close_on_success,
                                        **({"done_note": done_note} if done_note else {}))

    def terminal_finished(self, name: str) -> int | None:
        """Exit code of a Terminal window SKAZ opened (``None`` while it runs)."""
        return self._launcher.finished(name)

    # -- SKAZ conversations in Hermes' session store ----------------------------

    def _read_history(self) -> dict[str, Any]:
        try:
            raw = json.loads(self.history_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return raw if isinstance(raw, dict) else {}

    def pending_history(self) -> list[str]:
        """Session ids SKAZ created in its Hermes folder and has not deleted yet."""
        items = self._read_history().get("sessions")
        return [str(item) for item in items if isinstance(item, str)] if isinstance(items, list) else []

    def _write_history(self, ids: Sequence[str], *, attempts: Mapping[str, int] | None = None) -> None:
        """The pending ids with their failed-delete counts and first-seen times (kept for those that stay)."""
        old = self._read_history()
        keep = list(dict.fromkeys(ids))
        old_tries = old.get("attempts")
        tries = {**(old_tries if isinstance(old_tries, dict) else {}), **(attempts or {})}
        old_seen = old.get("first_seen")
        seen: dict[str, Any] = old_seen if isinstance(old_seen, dict) else {}
        now = datetime.now(UTC).isoformat(timespec="seconds")
        body = {"sessions": keep,
                "attempts": {item: int(tries[item]) for item in keep if item in tries},
                "first_seen": {item: str(seen.get(item) or now) for item in keep}}
        self.history_file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        temporary = self.history_file.with_suffix(".tmp")
        temporary.write_text(json.dumps(body) + "\n", encoding="utf-8")
        os.replace(temporary, self.history_file)

    def _remember(self, session_id: str) -> None:
        self._write_history([*self.pending_history(), session_id])

    # -- N6: live chat sessions (SKAZ's chat store deletes them, never the post-run delete) ---------

    def _read_chats(self) -> dict[str, dict[str, Any]]:
        try:
            raw = json.loads(self.chat_sessions_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        sessions = raw.get("sessions") if isinstance(raw, dict) else None
        if not isinstance(sessions, dict):
            return {}
        return {str(key): value if isinstance(value, dict) else {} for key, value in sessions.items()}

    def _write_chats(self, sessions: Mapping[str, Mapping[str, Any]]) -> None:
        self.chat_sessions_file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        temporary = self.chat_sessions_file.with_suffix(".tmp")
        temporary.write_text(json.dumps({"sessions": dict(sessions)}) + "\n", encoding="utf-8")
        os.replace(temporary, self.chat_sessions_file)

    def chat_sessions(self) -> list[str]:
        """Live chat sessions SKAZ keeps in its Hermes folder (until ``delete_session``)."""
        return list(self._read_chats())

    def _adopt(self, session_id: str) -> None:
        """A chat's session is SKAZ's chat store's from now on: off the post-run delete list."""
        chats = self._read_chats()
        if session_id not in chats:
            chats[session_id] = {}
            self._write_chats(chats)
        pending = self.pending_history()
        if session_id in pending:
            self._write_history([item for item in pending if item != session_id])

    def _release_chat(self, session_id: str) -> None:
        chats = self._read_chats()
        if chats.pop(session_id, None) is not None:
            self._write_chats(chats)

    def gateway_pid(self) -> int | None:
        """The running gateway of SKAZ's Hermes folder (0.22), ``None`` without one (0.21: in-process
        ACP, a new agent per process). Blocking: call it off the event loop."""
        daemon = find_gateway(self.home)
        return daemon.pid if daemon is not None else None

    async def _session_usage(self, session_id: str, usage: Mapping[str, Any]) -> dict[str, Any]:
        """This answer's usage in a live session (:func:`turn_usage_delta`); remembers the counters
        with the gateway that reported them (another gateway process = an agent counting from zero)."""
        gateway: int | None = None
        with contextlib.suppress(OSError):
            gateway = await disk_call(self.gateway_pid)
        chats = self._read_chats()
        entry = chats.get(session_id, {})
        last = entry.get("usage") if entry.get("gateway") == gateway and gateway is not None else None
        own = turn_usage_delta(usage, last if isinstance(last, dict) else None)
        counters = {key: usage[key] for key in USAGE_FIELDS if isinstance(usage.get(key), int)}
        chats[session_id] = {**entry, "gateway": gateway, "usage": counters}
        with contextlib.suppress(OSError):
            self._write_chats(chats)
        return own

    def _expired(self, session_id: str) -> bool:
        first = self._read_history().get("first_seen")
        seen = first.get(session_id) if isinstance(first, dict) else None
        try:
            since = datetime.fromisoformat(str(seen))
        except ValueError:
            return False
        return (datetime.now(UTC) - since).total_seconds() > HISTORY_TTL_S

    async def _forget(self, session_ids: Sequence[str]) -> None:
        """``hermes sessions delete <id> --yes`` in SKAZ's folder; ids it could not delete stay listed
        until ``MAX_DELETE_ATTEMPTS`` failures or ``HISTORY_TTL_S``, then they are given up."""
        located = self._locate("hermes")
        if located is None:
            return
        counted = self._read_history().get("attempts")
        tries: dict[str, int] = ({str(k): int(v) for k, v in counted.items()}
                                 if isinstance(counted, dict) else {})
        done: set[str] = set()
        failed: dict[str, int] = {}
        for session_id in session_ids:
            if self._expired(session_id):
                logger.warning("Giving up deleting Hermes session %s: older than %d days", session_id,
                               HISTORY_TTL_S // 86400)
                done.add(session_id)
                continue
            try:
                code, out = await disk_call(self._cli, located, "sessions", "delete", session_id, "--yes")
            except LauncherTampered:
                break  # nothing more runs against a Hermes that touched the user's launchers
            except (OSError, subprocess.SubprocessError):
                code, out = 1, ""
            # "No session '<id>'" (sessions_cmd._not_found): Hermes holds nothing of it (never prompted).
            if code == 0 or f"No session '{session_id}'" in out:
                done.add(session_id)
                continue
            failed[session_id] = tries.get(session_id, 0) + 1
            if failed[session_id] >= MAX_DELETE_ATTEMPTS:
                logger.warning("Giving up deleting Hermes session %s after %d attempts", session_id,
                               failed[session_id])
                done.add(session_id)
        if done or failed:
            left = [item for item in self.pending_history() if item not in done]
            self._write_history(left, attempts=failed)

    async def sweep_history(self) -> None:
        """Start of SKAZ: delete what earlier runs left in Hermes' store (a quit mid-answer, a failed delete).

        Never starts Hermes before the user's first check (B10) — nothing can be stored before that.
        """
        self._swept = True
        located = self._locate("hermes")
        if (located is None or not self.checked() or not (self.set_up() or self.pending_history())
                or self.repair_unfinished()):
            return
        running = {active.session_id for active in self._runs.values()}
        await self._forget([item for item in self.pending_history() if item not in running])
        if self._runs:
            return  # prune refuses while another Hermes process holds the store; next start
        if not await self._pin_chats(located):
            # N6: prune deletes every ENDED ACP session, and a chat's live session is ended between
            # answers (its last viewer left): without Hermes' keep flag on them, no prune.
            return
        with contextlib.suppress(OSError, subprocess.SubprocessError, LauncherTampered):
            # Ended ACP sessions SKAZ does not know by id (e.g. a compressed continuation of a stateless
            # run). Pinned sessions — the chats' — and their continuations are skipped by prune itself.
            await disk_call(self._cli, located, "sessions", "prune", "--source", "acp", "--yes")

    async def _pin_chats(self, located: Located) -> bool:
        """Hermes' durable keep flag on every chat session SKAZ keeps (``hermes sessions pin``; it
        covers the session's compression lineage, and ``prune`` skips pinned sessions and their
        continuations — v0.22.1+179 ``hermes_state_maintenance._not_pinned_sql``). ``True`` when every
        chat session is pinned or Hermes no longer has it; ``False`` (no prune) otherwise — e.g. a
        Hermes without ``pin``."""
        chats = self.chat_sessions()
        if not chats:
            return True
        try:
            code, out = await disk_call(self._cli, located, "sessions", "pin", *chats)
        except (OSError, subprocess.SubprocessError, LauncherTampered):
            return False
        if code == 0:
            return True
        settled = (f"Pinned session '{session_id}'" in out or f"No session '{session_id}'" in out
                   for session_id in chats)
        return code == 1 and all(settled)

    def _cli(self, located: Located, *args: str) -> tuple[int, str]:
        """A short Hermes command in SKAZ's folder, in a worker thread.

        Not ``run_capture``: these run in the background, and an asyncio task cancelled while its
        subprocess is being created (app or test loop closing) waits for that process forever.
        """
        argv = [str(located.binary), *args]
        refuse_sudo(argv)
        watch = self.watch(located)
        process = subprocess.Popen(argv, env=self.environment(located), start_new_session=True,
                                   stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL)
        CHILDREN.add(process, group=True)
        try:
            out, _ = process.communicate(timeout=self._status_timeout)
        except subprocess.TimeoutExpired:
            kill_group(process.pid)
            process.communicate()
            raise
        finally:
            if process.returncode is not None:
                CHILDREN.discard(process)
            watch.check()
        return process.returncode, out.decode(errors="replace")

    def sweep_at_start(self) -> bool:
        """App start: sweep in the background if Hermes was checked; never starts it before (B10).

        An unchecked Hermes holds nothing of SKAZ's yet; its first use after the check sweeps.
        """
        if not self.checked():
            return False
        self._sweep_once()
        return True

    def _sweep_once(self) -> None:
        if not self._swept:
            self._swept = True
            self._in_background(self.sweep_history())

    def _in_background(self, work: Coroutine[Any, Any, None]) -> None:
        task = asyncio.create_task(work, name="hermes-history")
        self._history_tasks.add(task)
        task.add_done_callback(self._history_tasks.discard)

    async def settle_history(self) -> None:
        """Wait for the deletions started so far (tests; nothing in the app waits for them)."""
        while self._history_tasks:
            await asyncio.gather(*list(self._history_tasks), return_exceptions=True)

    # -- ACP process ------------------------------------------------------------

    @contextlib.asynccontextmanager
    async def _acp(self, located: Located, work: Path,
                   active: _ActiveRun | None = None) -> AsyncIterator[tuple[AcpConnection, dict[str, Any]]]:
        if self.repair_unfinished():
            raise _Refused(Failed("", "incompatible", REPAIR_NOTE))
        self.prepare()
        work.mkdir(mode=0o700, parents=True, exist_ok=True)
        argv = [str(located.binary), "acp"]
        refuse_sudo(argv)
        try:
            watch = self.watch(located)
        except LauncherTampered as error:
            raise _Refused(Failed("", "incompatible", str(error))) from error
        process = await asyncio.create_subprocess_exec(
            *argv, cwd=str(work), env=self.environment(located), start_new_session=True,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            limit=NDJSON_MAX_FRAME_BYTES,
        )
        CHILDREN.add(process, group=True)  # quitting SKAZ signals it first (knowledge.shutdown)
        if active is not None:
            active.process = process
        assert process.stdin is not None and process.stdout is not None and process.stderr is not None
        tail: deque[str] = deque(maxlen=60)
        drain = asyncio.create_task(_drain(process.stderr, tail))
        connection = AcpConnection(process.stdout, process.stdin,
                                   on_request=active.requests if active is not None else _Requests())
        if active is not None:
            active.connection = connection
        try:
            try:
                initialized = await connection.request("initialize", {
                    "protocolVersion": PROTOCOL_VERSION,
                    "clientCapabilities": {"fs": {"readTextFile": False, "writeTextFile": False},
                                           "terminal": False},
                    "clientInfo": {"name": "skaz", "title": "SKAZ", "version": "1"},
                    **({"_meta": {_FALLBACK_SETUP_META: list(active.disabled_fallbacks)}}
                       if active and active.disabled_fallbacks else {}),
                }, timeout=self._start_timeout)
            except (AcpClosed, AcpError, TimeoutError) as error:
                await asyncio.sleep(0)
                if active and active.disabled_fallbacks:
                    raise _Refused(_fallback_policy_failure("")) from error
                raise _Refused(self._startup_failure(tail, error)) from error
            try:
                watch.check()  # Hermes publishes launchers while it boots, before it answers ``initialize``
            except LauncherTampered as error:
                raise _Refused(Failed("", "incompatible", str(error))) from error
            yield connection, initialized
        finally:
            await connection.close()
            if process.returncode is None:
                kill_group(process.pid, signal.SIGTERM)
                try:
                    await asyncio.wait_for(process.wait(), 3)
                except TimeoutError:
                    kill_group(process.pid)
                    await process.wait()
            CHILDREN.discard(process)
            drain.cancel()
            await asyncio.gather(drain, return_exceptions=True)
            with contextlib.suppress(LauncherTampered):
                watch.check()  # a late change pointing into SKAZ's folder is put back here too
            with contextlib.suppress(OSError):
                await disk_call(self.adopt_gateway)  # Hermes 0.22 started (or used) its gateway

    # -- Hermes 0.22 gateway daemon (decision B18) ---------------------------------

    def adopt_gateway(self) -> GatewayDaemon | None:
        """Register the running gateway of SKAZ's own Hermes folder with the app's children, so
        quitting SKAZ stops it (``knowledge.shutdown``); never a process of another folder
        (``hermes_gateway.find_gateway``). Blocking: call it off the event loop."""
        daemon = find_gateway(self.home)
        if daemon is None:
            return None
        known = self._gateway
        if known is None or known.pid != daemon.pid or known.returncode is not None:
            if known is not None:
                CHILDREN.discard(known)
            self._gateway = known = daemon
            CHILDREN.add(daemon, group=True)
        return known

    async def aclose(self, *, wait_s: float = 2.0) -> None:
        """Backend shutdown: stop the gateway of SKAZ's Hermes folder (a planned stop for Hermes) and
        give it ``wait_s`` to end; ``knowledge.shutdown`` sends SIGKILL to it if it is still there."""
        with contextlib.suppress(OSError):
            daemon = await disk_call(self.adopt_gateway)
            if daemon is None or not await disk_call(daemon.deliver, signal.SIGTERM):
                return
            deadline = asyncio.get_running_loop().time() + wait_s
            while daemon.returncode is None and asyncio.get_running_loop().time() < deadline:
                await asyncio.sleep(0.05)

    def _startup_failure(self, tail: deque[str], error: BaseException) -> Failed:
        text = " ".join(tail)
        if "agent-client-protocol" in text or "No module named 'acp'" in text:
            return Failed("", "incompatible",
                          "Hermes Agent is installed without ACP support. Update Hermes from SKAZ to add it.")
        if isinstance(error, TimeoutError):
            return Failed("", "other", "Hermes Agent took too long to start. Try again.")
        return Failed("", "other", "Hermes Agent stopped while starting.")

    # -- run --------------------------------------------------------------------

    def run(self, turn: AgentTurn) -> AsyncIterator[AgentEvent]:
        if turn.run_id in self._runs:
            raise ValueError(f"Run {turn.run_id} is already active.")
        active = _ActiveRun()
        self._runs[turn.run_id] = active
        return self._events(turn, active)

    async def interrupt(self, run_id: str) -> None:
        active = self._runs.get(run_id)
        if active is None:
            return
        active.cancel.set()
        if active.connection is not None and active.session_id is not None:
            with contextlib.suppress(AcpClosed, ConnectionError):
                await active.connection.notify("session/cancel", {"sessionId": active.session_id})
        elif active.process is not None and active.process.returncode is None:
            kill_group(active.process.pid, signal.SIGTERM)

    async def _events(self, turn: AgentTurn, active: _ActiveRun) -> AsyncIterator[AgentEvent]:
        run_id = turn.run_id
        live = turn.session is not None
        # A live session keeps one stable folder; a stateless run gets its own, removed afterwards.
        work = self.runs_dir / (CHAT_DIR if live else uuid.uuid4().hex)
        granted = False
        try:
            if turn.tools and self.mcp is None:
                yield Failed(run_id, "other", NO_TOOL_ACCESS, unsent=True, permanent=True)
                return
            located = self._locate("hermes")
            if located is None:
                yield Failed(run_id, "incompatible", NOT_INSTALLED)
                return
            if not self.checked():
                yield Failed(run_id, "other", FIRST_CHECK, unsent=True, permanent=True)
                return
            self._sweep_once()
            try:
                version, _ = await self._version(located)
            except LauncherTampered as error:
                yield Failed(run_id, "incompatible", str(error))
                return
            if version is None and self._repair is not None:
                yield Failed(run_id, "incompatible", REPAIR_NOTE, unsent=True)
                return
            if version is None or version < MIN_HERMES_VERSION:
                yield Failed(run_id, "incompatible", f"This Hermes Agent version can't be used. Update to "
                                                     f"{dotted(MIN_HERMES_VERSION)} or newer.")
                return
            if turn.session is not None and turn.session.mode == "revert":
                # Never planned (``sessions.revert`` is False): a new seeded session is the honest answer.
                yield Failed(run_id, "other", SESSION_LOST, unsent=True, session_lost=True)
                return
            prompt = hermes_prompt(turn)
            servers: list[dict[str, Any]] = []
            if turn.tools:
                assert self.mcp is not None
                access = self.mcp.grant(run_id, turn.tools)
                granted = True
                servers.append({"type": "http", "name": MCP_SERVER_NAME, "url": access.url,
                                "headers": [{"name": "Authorization", "value": f"Bearer {access.token}"}]})
            if self._disabled_fallbacks is not None:
                active.disabled_fallbacks = await disk_call(self._disabled_fallbacks)
            async with self._acp(located, work, active) as (connection, initialized):
                self._transport_probe = parse_acp_transport_probe("hermes", initialized)
                async for event in self._session(turn, prompt, servers, work, connection, active,
                                                 initialized=initialized):
                    yield event
        except _Refused as refused:
            failure = refused.failure
            stopped = active.cancel.is_set()
            # Refusals happen while Hermes starts, before the request is sent (``_Refused``).
            yield (Failed(run_id, "cancelled", "The answer was stopped.", unsent=True) if stopped
                   else replace(failure, run_id=run_id, unsent=True))
        except (OSError, ValueError) as error:
            yield Failed(run_id, "other", "SKAZ couldn't start Hermes Agent." if isinstance(error, OSError)
                         else str(error), unsent=not active.prompted)
        finally:
            self._runs.pop(run_id, None)
            if granted and self.mcp is not None:
                self.mcp.revoke(run_id)
            if not live:
                shutil.rmtree(work, ignore_errors=True)
            if active.session_id and active.forget:  # the ACP process has ended here (``_acp`` closed it)
                self._in_background(self._forget([active.session_id]))

    async def _session(self, turn: AgentTurn, prompt: str, servers: list[dict[str, Any]], work: Path,
                       connection: AcpConnection, active: _ActiveRun, *,
                       initialized: Mapping[str, Any] | None = None) -> AsyncIterator[AgentEvent]:
        run_id = turn.run_id
        setup_meta = (initialized or {}).get("_meta")
        if active.disabled_fallbacks and (not isinstance(setup_meta, Mapping)
                                          or setup_meta.get(_FALLBACK_SETUP_META) is not True):
            raise _Refused(_fallback_policy_failure(run_id))
        if active.disabled_fallbacks and turn.visuals:
            raise _Refused(_fallback_policy_failure(run_id))
        plan = turn.session
        if plan is not None and plan.mode != "start" and plan.session_id:
            session = await self._load(run_id, plan.session_id, servers, work, connection)
            session_id = plan.session_id
            active.session_id = session_id
        else:
            try:
                session = await connection.request("session/new", {"cwd": str(work), "mcpServers": servers},
                                                   timeout=self._start_timeout)
            except AcpError as error:
                kind, message = classify_error(error.details())
                raise _Refused(Failed(run_id, kind, message)) from error
            except (AcpClosed, TimeoutError) as error:
                raise _Refused(Failed(run_id, "other", "Hermes Agent stopped while starting.")) from error
            session_id = str(session.get("sessionId") or "")
            active.session_id = session_id
            if session_id:
                active.forget = True
                self._remember(session_id)  # before any prompt: Hermes saves the session from the first one
        await self._select_model(turn, session, connection, session_id, active.requests,
                                 scoped=bool(active.disabled_fallbacks))
        if turn.visuals:
            probe = parse_acp_transport_probe("hermes", initialized)
            if probe.transport_supports_image is not True:
                raise _Refused(
                    Failed(
                        run_id,
                        "incompatible",
                        probe.reason or "Hermes ACP transport does not support images.",
                        unsent=True,
                    )
                )
            try:
                prompt_blocks = await disk_call(
                    build_acp_prompt_blocks,
                    prompt,
                    turn.visuals,
                    engine="hermes",
                    model_id=turn.model,
                    session_id=session_id,
                )
            except (VisualAuthorizationError, VisualPayloadTooLargeError) as error:
                raise _Refused(Failed(run_id, "incompatible", str(error), unsent=True)) from error
        else:
            prompt_blocks = [{"type": "text", "text": prompt}]
        params: dict[str, Any] = {"sessionId": session_id, "prompt": prompt_blocks}
        denied = active.disabled_fallbacks
        if denied:
            try:
                gated = await connection.request("session/set_config_option", {
                    "sessionId": session_id, "configId": _FALLBACK_POLICY_OPTION, "value": "check",
                    "_meta": {_FALLBACK_POLICY_META: list(denied)},
                }, timeout=self._start_timeout)
            except (AcpError, AcpClosed, TimeoutError) as error:
                raise _Refused(_fallback_policy_failure(run_id)) from error
            token = _policy_meta(gated)
            meta = gated.get("_meta")
            listing = meta.get("skazToolsListingV1") if isinstance(meta, dict) else None
            if (not isinstance(token, str) or not re.fullmatch(r"[0-9a-f]{32}", token)
                    or not isinstance(listing, str)):
                raise _Refused(_fallback_policy_failure(run_id))
            params["_meta"] = {_FALLBACK_POLICY_META: list(denied), "skazFallbackTicketV1": token}
        else:
            listing = await self._local_command(connection, session_id, "/tools")
        if not tools_listing_allowed(listing):
            raise _Refused(Failed(run_id, "incompatible", LIMITS_NOT_APPLIED))
        if failure := await turn.account_failure():
            raise _Refused(failure)
        if active.cancel.is_set():
            yield Failed(run_id, "cancelled", "The answer was stopped.")
            return
        if plan is not None:
            if not session_id:
                raise _Refused(Failed(run_id, "incompatible", "Hermes replied in an unexpected format."))
            # The chat's store holds the session from here (``SessionBound`` is recorded at once): it
            # leaves the post-run delete and is deleted with the chat (``delete_session``).
            self._adopt(session_id)
            active.forget = False
            yield SessionBound(run_id, session_id, f"turn-{uuid.uuid4().hex}")
        watcher = asyncio.create_task(self._stop_after_cancel(active))
        try:
            active.prompted = True  # from here the request may have reached the model
            request = asyncio.create_task(connection.request("session/prompt", params))
            async for event in self._updates(run_id, session_id, connection, request):
                yield event
            try:
                reply = request.result()
            except AcpError as error:
                if active.cancel.is_set():
                    yield Failed(run_id, "cancelled", "The answer was stopped.")
                    return
                if (denied and isinstance(error.data, dict)
                        and error.data.get("reason") == "skaz_fallback_policy_unavailable"):
                    yield _fallback_policy_failure(run_id)
                    return
                kind, message = classify_error(error.details())
                yield Failed(run_id, kind, message)
                return
            except AcpClosed:
                yield (Failed(run_id, "cancelled", "The answer was stopped.") if active.cancel.is_set()
                       else Failed(run_id, "other", "Hermes Agent stopped unexpectedly."))
                return
            stop = reply.get("stopReason")
            if stop == "cancelled" or active.cancel.is_set():
                yield Failed(run_id, "cancelled", "The answer was stopped.")
            elif stop == "refusal":
                yield Failed(run_id, "other", "Hermes declined to answer this request.")
            elif stop == "max_tokens":
                yield Failed(run_id, "other", "The answer reached the model's output limit before it ended.")
            else:
                raw_usage = reply.get("usage")
                usage: dict[str, Any] = raw_usage if isinstance(raw_usage, dict) else {}
                if plan is not None and usage:
                    usage = await self._session_usage(session_id, usage)
                yield Completed(run_id, hermes_usage(usage))
        finally:
            watcher.cancel()
            await asyncio.gather(watcher, return_exceptions=True)

    async def _load(self, run_id: str, session_id: str, servers: list[dict[str, Any]], work: Path,
                    connection: AcpConnection) -> dict[str, Any]:
        """``session/load`` of a chat's live session with this answer's SKAZ MCP server; any refusal or
        an empty reply (0.21: ``null`` for an unknown id) is ``session_lost`` — nothing was sent. The
        history Hermes replays before its reply is discarded."""
        lost = Failed(run_id, "other", SESSION_LOST, unsent=True, session_lost=True)
        try:
            session = await connection.request(
                "session/load", {"sessionId": session_id, "cwd": str(work), "mcpServers": servers},
                timeout=self._start_timeout)
        except AcpError as error:
            raise _Refused(lost) from error
        except (AcpClosed, TimeoutError) as error:
            raise _Refused(Failed(run_id, "other", "Hermes Agent stopped while starting.")) from error
        connection.discard_notifications()
        if not session:
            raise _Refused(lost)
        return session

    async def _select_model(self, turn: AgentTurn, session: Mapping[str, Any], connection: AcpConnection,
                            session_id: str, requests: _Requests, *, scoped: bool = False) -> None:
        state = session.get("models") or {}
        current = state.get("currentModelId")
        model = turn.model or (current if isinstance(current, str) else None)
        if self._refuse_route is not None:
            reason = await disk_call(self._refuse_route, model)
            if reason is not None:
                raise _Refused(Failed(turn.run_id, "other", reason, unsent=True, permanent=True))
        if not turn.model:
            if self._native_account is not None:
                reason = await self._native_account(model)
                if reason is not None:
                    raise _Refused(Failed(turn.run_id, "auth", reason, unsent=True, permanent=True))
            return
        available = {str(m.get("modelId")) for m in state.get("availableModels") or [] if isinstance(m, dict)}
        if not scoped and turn.model not in available:
            raise _Refused(Failed(turn.run_id, "incompatible",
                                  "This model is not set up in Hermes. Choose it in the Hermes setup."))
        if state.get("currentModelId") != turn.model:
            try:
                with requests.switching(session_id, turn.model):
                    await connection.request("session/set_model",
                                             {"sessionId": session_id, "modelId": turn.model},
                                             timeout=self._start_timeout)
            except (AcpError, AcpClosed, TimeoutError) as error:
                if scoped:
                    raise _Refused(_fallback_policy_failure(turn.run_id)) from error
                raise _Refused(Failed(turn.run_id, "incompatible",
                                      "Hermes could not switch to this model.")) from error

    async def _local_command(self, connection: AcpConnection, session_id: str, command: str) -> str:
        """Run a Hermes slash command (handled locally, never sent to the model) and return its text."""
        request = asyncio.create_task(connection.request(
            "session/prompt", {"sessionId": session_id, "prompt": [{"type": "text", "text": command}]},
            timeout=self._start_timeout))
        parts: list[str] = []
        async for method, params in _until(connection, request):
            update = params.get("update") or {}
            if method == "session/update" and update.get("sessionUpdate") == "agent_message_chunk":
                text = _chunk_text(update)
                if not _TOOLS_CHANGED.fullmatch(text):
                    parts.append(text)
        with contextlib.suppress(AcpError, AcpClosed, TimeoutError):
            request.result()
        return "".join(parts)

    async def _updates(self, run_id: str, session_id: str, connection: AcpConnection,
                       request: asyncio.Task[dict[str, Any]]) -> AsyncIterator[AgentEvent]:
        names: dict[str, str] = {}
        async for method, params in _until(connection, request):
            if method != "session/update" or params.get("sessionId") not in (None, session_id):
                continue
            update = params.get("update") or {}
            kind = update.get("sessionUpdate")
            if kind == "agent_message_chunk":
                text = _chunk_text(update)
                if text and not _TOOLS_CHANGED.fullmatch(text):
                    yield TextDelta(run_id, text)
            elif kind == "tool_call":
                call_id = str(update.get("toolCallId") or "")
                name = str(update.get("title") or "").split(":", 1)[0].strip()
                names[call_id] = name
                raw = update.get("rawInput")
                yield ToolCall(run_id, call_id, hermes_tool_name(name), raw if isinstance(raw, dict) else {})
            elif kind == "tool_call_update" and update.get("status") in ("completed", "failed"):
                call_id = str(update.get("toolCallId") or "")
                yield ToolResult(run_id, call_id, _tool_output(update), update.get("status") == "failed")

    async def _stop_after_cancel(self, active: _ActiveRun) -> None:
        await active.cancel.wait()
        process = active.process
        if process is None:
            return
        try:
            await asyncio.wait_for(process.wait(), self._grace)
        except TimeoutError:
            kill_group(process.pid, signal.SIGTERM)


async def _until(connection: AcpConnection, request: asyncio.Task[dict[str, Any]],
                 ) -> AsyncIterator[tuple[str, dict[str, Any]]]:
    """Notifications in order until ``request`` has its reply (then whatever already arrived)."""
    queue = connection.notifications
    while True:
        getter = asyncio.create_task(queue.get())
        done, _ = await asyncio.wait({request, getter}, return_when=asyncio.FIRST_COMPLETED)
        if getter in done:
            item = getter.result()
            if item is None:
                await asyncio.wait({request})
                return
            yield item
            continue
        getter.cancel()
        await asyncio.gather(getter, return_exceptions=True)
        while not queue.empty():
            item = queue.get_nowait()
            if item is None:
                queue.put_nowait(None)
                return
            yield item
        return


async def _drain(stream: asyncio.StreamReader, tail: deque[str]) -> None:
    """Keep the last stderr lines for startup diagnosis only; never logged or shown."""
    while True:
        line = await stream.readline()
        if not line:
            return
        tail.append(line.decode(errors="replace").strip())
