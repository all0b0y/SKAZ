"""OpenCode on the ``AgentEngine`` interface over ACP (W-1, decision 8 of 2026-10-20).

SKAZ starts ``opencode acp`` (Agent Client Protocol, JSON-RPC on stdio) with its own OpenCode
folder, ``<data_dir>/agents/opencode``: ``HOME``, ``XDG_CONFIG_HOME``, ``XDG_DATA_HOME``,
``XDG_CACHE_HOME``, ``XDG_STATE_HOME`` and ``TMPDIR`` all point inside it (``opencode debug paths``
on 1.17.18 shows every global path follows them). The user's ``~/.config/opencode``,
``~/.local/share/opencode`` (``auth.json``), ``~/.claude`` and API keys in SKAZ's own environment are
never seen: the environment is allowlisted (:func:`~..install.system.base_env`). Sign-in to model
providers happens in OpenCode itself: ``login`` opens ``opencode auth login`` for SKAZ's folder in
Terminal; OpenCode writes the credential to SKAZ's ``auth.json``, which SKAZ never reads.
Separately, SKAZ-managed accounts supply provider settings with private file references.

OpenCode 2.0+ uses ``--standalone`` for short CLI commands (never ACP), ``debug agents`` for the
resolved policy, JSON ``auth list`` and ``api model.list`` for credentials/catalogue (empty on 2.4.5:
a fresh server answers before its plugins load — then one private ``opencode serve`` is asked).
v2 permissions, variants and costs are normalized alongside v1's shapes. Per-turn MCP config sets
``codemode: false`` so SKAZ tools stay directly callable; only instructions are kept between live
turns, never MCP tokens.
v2.3.0 shapes are covered by fakes from the F5 brief's offline probe; no model is called by the tests.

Checked on OpenCode 1.17.18 (the installed binary, offline, isolated folder; source read from the
bundled JavaScript of that binary — no model was called):

* ``initialize``: ``mcpCapabilities.http``, one auth method ``opencode-login`` (terminal).
* ``session/new`` registers the ``mcpServers`` of the request as remote MCP servers of that
  directory (``n.mcp.add``); their tools are named ``<server>_<tool>`` with ``[^a-zA-Z0-9_-]``
  replaced by ``_`` — SKAZ's are ``skaz_<tool>``. The result has ``configOptions``: ``model``
  (``provider/model``), ``effort`` (category ``thought_level``, the model's *variants*, only when the
  model has some) and ``mode`` (the primary agents). Both are changed with
  ``session/set_config_option``.
* Text starting with ``/`` runs an OpenCode command instead of a prompt; SKAZ never sends one.
* Tool limits: the pinned policy (:data:`OPENCODE_POLICY`, the folder's global ``opencode.json``,
  plus ``OPENCODE_PERMISSION``) denies every permission (``"*": "deny"``) and allows only
  ``skaz_*`` on SKAZ's own primary agent ``skaz``; every other agent (``build``, ``plan``,
  ``general``, ``explore``, ``title``, ``summary``) is disabled, so no extra model call (session
  titles go to a "small" model) and no subagent. OpenCode removes a tool whose last matching rule
  is ``deny`` with pattern ``*``; before using OpenCode SKAZ reads the resolved agent with
  ``opencode debug agent skaz`` (local, no model) and refuses unless :func:`limits_applied`. Web
  tools (``webfetch``/``websearch``) are therefore off as well — web search is a separate task (W-2).
  A ``tool_call`` of any non-SKAZ tool during a run stops the run; permission requests are refused.
* Project files are not read: ``OPENCODE_DISABLE_PROJECT_CONFIG`` (no AGENTS.md/CLAUDE.md or
  ``.opencode`` above the run folder), ``OPENCODE_DISABLE_CLAUDE_CODE`` (no ``~/.claude``),
  ``OPENCODE_DISABLE_EXTERNAL_SKILLS``.
* Instructions: per run, ``OPENCODE_CONFIG`` names a file in the run folder setting the ``skaz``
  agent's ``prompt``, which replaces OpenCode's own coding prompt (``LLMRequestPrep.prepare``:
  ``agent.prompt ? [agent.prompt] : provider prompt``). OpenCode substitutes ``{env:…}`` and
  ``{file:…}`` in the *raw text* of config files (verified: ``{env:HOME}`` became the path), so SKAZ
  writes every brace inside the prompt as ``\\u007b``/``\\u007d``: the JSON value is the same text,
  the substitution never sees it.
* Free models: without any credential OpenCode still lists the free models of its own ``opencode``
  provider (``apiKey: "public"``) and picks one as the default. SKAZ never uses a provider the user
  has not signed in to in SKAZ's OpenCode folder: those models are not offered and never run.
  Signed in to OpenCode itself, its free tier (its own provider at zero cost, ``…-free``) still
  refuses every client but the OpenCode app (verified 1.17.18: ``-32603 … free tier can only be used
  from within OpenCode``), so SKAZ never offers those models and refuses them before sending.
* MCP calls: OpenCode's per-call limit is the server's ``timeout`` ?? ``experimental.mcp_timeout``
  ?? the MCP SDK default (60 s, reset on progress); servers given over ACP carry none, so the policy
  sets ``experimental.mcp_timeout`` to the largest timer value — a SKAZ tool waiting for the user's
  decision is not cut off by OpenCode.
* History: OpenCode keeps every session in ``<XDG_DATA_HOME>/opencode/opencode.db``; SKAZ deletes
  each run's session with ``opencode session delete <id>`` once the ACP process ended and retries
  ids it could not delete at the next start (``opencode-sessions.json``).
* Live chat sessions (N6, ``.dev/docs/backlog-2026-10-26/N6-CONTRACT.md`` §2, §8): a chat turn with a
  ``SessionPlan`` keeps its OpenCode session. ``start``: ``session/new`` in the stable folder
  ``<root>/chat``, prompted with ``agents.history.seed_prompt``; the run config holding the ``skaz``
  agent's prompt (the instructions) is kept as ``<root>/sessions/<id>.json`` so every later answer
  runs under the instructions the session started with (OpenCode reads the agent prompt from the
  config on every model call). ``continue``: ``session/resume`` (1.17.18 ``ACP.resumeSession``:
  ``session.get`` with ``throwOnError`` — an unknown id is an error —, no history replay; MCP servers
  re-registered from the request), falling back to ``session/load`` (replays the history, discarded)
  where ``resume`` is unknown; only the new message is prompted. A refused resume or a missing kept
  config is ``session_lost``. The session leaves the post-run delete once ``SessionBound`` hands it to
  SKAZ's chat store; ``delete_session`` runs ``opencode session delete <id>`` ("Session not found" =
  already gone) and removes the kept config. Compaction: OpenCode compacts by itself
  (``SessionCompaction``, a ``summary`` assistant message of agent ``compaction``) and publishes
  ``session.compacted`` on its bus, but its ACP layer forwards only ``permission.asked`` and
  ``message.part.*`` events, so SKAZ sees no compaction and never emits ``Compacted``. Not verified
  (no model was run): whether the compaction summary's own text deltas reach the ACP client as
  ``agent_message_chunk`` (``handlePartDelta`` does not filter ``summary`` messages).
"""
from __future__ import annotations

import asyncio
import contextlib
import contextvars
import json
import logging
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import time
import uuid
from collections import deque
from collections.abc import AsyncIterator, Awaitable, Callable, Coroutine, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

import httpx

from ...native_io import disk_call
from ...visual_transport041.capabilities import (
    AdapterTransportProbe,
    parse_acp_transport_probe,
    parse_opencode_model_visual,
)
from ...visual_transport041.payloads import (
    NDJSON_MAX_FRAME_BYTES,
    VisualAuthorizationError,
    VisualPayloadTooLargeError,
    build_acp_prompt_blocks,
)
from ..install.system import (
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
from ..permissions.refusals import OUTSIDE, refused
from ..processes import CHILDREN
from .acp_client import METHOD_NOT_FOUND, PROTOCOL_VERSION, AcpClosed, AcpConnection, AcpError
from .engine import (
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
from .history import seed_prompt
from .mcp_access import MCP_SERVER_NAME, NO_TOOL_ACCESS, McpAccessProvider
from .transcript import render_prompt
from .usage import opencode_usage

logger = logging.getLogger(__name__)
_CATALOGUE_READ = contextvars.ContextVar("opencode_catalogue_read", default=False)


class _QuietCatalogueRead(logging.Filter):
    """Drops httpx's line per request while one private server is polled for its plugins."""

    def filter(self, record: logging.LogRecord) -> bool:
        return not _CATALOGUE_READ.get()


logging.getLogger("httpx").addFilter(_QuietCatalogueRead())

#: The OpenCode build SKAZ verified (ACP config options, ``debug agent``, permission rules). Older
#: builds are refused; :func:`limits_applied` guards newer ones on every check.
MIN_OPENCODE_VERSION: Version = (1, 17, 18)
_VERSION = re.compile(r"^\s*(?:opencode\s+)?v?(\d+)\.(\d+)\.(\d+)", re.MULTILINE)
OPENCODE_V2: Version = (2, 0, 0)
NAME = "OpenCode"
NOT_INSTALLED = "OpenCode is not installed."
NO_PROVIDER = "Sign in to a model provider in OpenCode (opened from SKAZ) to use OpenCode."
LIMITS_NOT_APPLIED = "SKAZ couldn't verify OpenCode's tool permissions. No request was sent."
MODE_NOT_VERIFIED = "OpenCode didn't confirm SKAZ's restricted mode. No request was sent."
TOOL_BLOCKED = "OpenCode requested a tool not allowed for this task. SKAZ cancelled the request."
UNREADABLE_NOTE = "OpenCode started but didn't say its version. Check it again."
RUN_FAIL_NOTE = "SKAZ couldn't start OpenCode. Check it again; if that keeps happening, reinstall it."
CHOOSE_MODEL = "Choose an OpenCode model in SKAZ: it has no model of a provider you signed in to."
MODEL_UNAVAILABLE = "This model is not available in OpenCode now. Choose another one."
EFFORT_UNAVAILABLE = "This reasoning level is not available for this model in OpenCode."
FREE_TIER_NOTE = ("OpenCode's free models work only inside the OpenCode app, not in SKAZ. "
                  "Choose another model in the message field.")
SIGN_IN_NAME = "opencode-sign-in"
SIGN_IN_TITLE = "SKAZ opened the OpenCode sign-in for SKAZ's own OpenCode folder."
#: SKAZ's own primary agent in OpenCode.
SKAZ_AGENT = "skaz"
#: OpenCode's own provider: free models without a credential (``apiKey: "public"``).
FREE_PROVIDER = "opencode"
#: Its name as ``opencode auth list`` prints it (models.dev ``name``).
FREE_PROVIDER_NAME = "OpenCode"
TOOL_PREFIX = f"{MCP_SERVER_NAME}_"
#: Largest ``setTimeout`` value; OpenCode passes it to the MCP SDK as the per-call timeout.
MCP_TIMEOUT_MS = 2_147_483_647
#: Built-in tools of v1/v2 (some are experimental or model-dependent).
#: All must be denied; so must any other name.
BUILTIN_TOOLS = (
    "apply_patch", "bash", "batch", "browser", "codesearch", "edit", "execute", "glob", "grep",
    "invalid", "list", "lsp",
    "multiedit", "patch", "plan_enter", "plan_exit", "question", "read", "skill", "task", "todoread",
    "todowrite", "webfetch", "websearch", "write",
)
#: OpenCode's own agents, all off for SKAZ (``title``/``summary`` would call a "small" model).
DISABLED_AGENTS = ("build", "plan", "general", "explore", "title", "summary")
DENY_ALL: dict[str, str] = {"*": "deny"}
SKAZ_PERMISSION: dict[str, str] = {"*": "deny", f"{TOOL_PREFIX}*": "allow"}
OPENCODE_POLICY: dict[str, Any] = {
    "$schema": "https://opencode.ai/config.json",
    "autoupdate": False,
    "share": "disabled",
    "snapshot": False,
    "lsp": False,
    "formatter": False,
    "plugin": [],
    "instructions": [],
    "mcp": {},
    "default_agent": SKAZ_AGENT,
    "permission": DENY_ALL,
    "tools": {"*": False},
    "experimental": {"mcp_timeout": MCP_TIMEOUT_MS},
    "agent": {
        SKAZ_AGENT: {"mode": "primary", "description": "SKAZ library assistant",
                     "permission": SKAZ_PERMISSION, "tools": {"*": False, f"{TOOL_PREFIX}*": True}},
        **{name: {"disable": True} for name in DISABLED_AGENTS},
    },
}
#: OpenCode's own switches (``RuntimeFlags`` in 1.17.18). Never ``OPENCODE_ENABLE_EXA`` (web search).
OPENCODE_FLAGS: dict[str, str] = {
    "OPENCODE_DISABLE_AUTOUPDATE": "1",
    "OPENCODE_DISABLE_SHARE": "1",
    "OPENCODE_DISABLE_PROJECT_CONFIG": "1",
    "OPENCODE_DISABLE_CLAUDE_CODE": "1",
    "OPENCODE_DISABLE_EXTERNAL_SKILLS": "1",
    "OPENCODE_DISABLE_LSP_DOWNLOAD": "1",
}
#: Shown in the Terminal window SKAZ opens (the values SKAZ sets; nothing secret).
SHOWN_ENV = ("PATH", "HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
             "XDG_STATE_HOME", *OPENCODE_FLAGS, "OPENCODE_PERMISSION")
HISTORY_FILE = "opencode-sessions.json"
#: The start-up sweep leaves a kept session changed within this many seconds (it may be starting).
SWEEP_MIN_AGE_S = 600.0
MAX_DELETE_ATTEMPTS = 5
#: N6: one OpenCode session per chat, continued with ``session/resume``; OpenCode ACP has no revert.
OPENCODE_SESSIONS = SessionSupport(live=True, revert=False)
SESSION_LOST = "OpenCode couldn't continue this chat's conversation."
#: What ``opencode session delete`` says for an id it doesn't hold (1.17.18 ``Cli.session.delete``).
SESSION_NOT_FOUND = "Session not found"
_SESSION_ID = re.compile(r"[A-Za-z0-9_-]{1,200}")
_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
_COUNT = re.compile(r"(\d+)\s+credentials?\b")
_CREDENTIAL_TYPES = frozenset({"api", "oauth", "wellknown"})
#: 2.4.5 ``opencode models`` polls ``plugin.list`` this often, for at most this long, before
#: ``model.list``: the catalogue is filled only once the plugins have loaded.
PLUGIN_POLL_S = 0.025
PLUGIN_SETTLE_S = 5.0
_LISTENING = re.compile(r"http://127\.0\.0\.1:\d+")


# -- pure helpers ---------------------------------------------------------------


def parse_opencode_version(text: str) -> Version | None:
    return parse_version(text, _VERSION)


def user_opencode_dirs(home: Path | None = None) -> tuple[Path, ...]:
    base = home or Path.home()
    return (base / ".config" / "opencode", base / ".local" / "share" / "opencode", base / ".opencode",
            base / ".cache" / "opencode", base / ".local" / "state" / "opencode")


def ensure_private_folder(path: Path, *, home: Path | None = None) -> Path:
    """SKAZ's OpenCode folder must never be (or be inside) one of the user's own OpenCode folders."""
    resolved = path.expanduser().resolve()
    for own in user_opencode_dirs(home):
        mine = own.expanduser().resolve()
        if resolved == mine or mine in resolved.parents or resolved in mine.parents:
            raise ValueError("SKAZ must not use your own OpenCode folders.")
    return resolved


def _wildcard(pattern: str, name: str) -> bool:
    """OpenCode's ``Wildcard.match``: ``*`` any run, ``?`` one character, the whole name."""
    regex = re.escape(pattern).replace(r"\*", ".*").replace(r"\?", ".")
    return re.fullmatch(regex, name, re.DOTALL) is not None


def _decision(rules: Sequence[Mapping[str, Any]], tool: str) -> str:
    """Whole-tool decision on normalized v1 rules. A scoped denial cannot reopen a tool;
    a scoped allow/ask keeps at least part of it available."""
    for rule in reversed(rules):
        if _wildcard(str(rule.get("permission", "")), tool):
            if rule.get("pattern") == "*":
                return str(rule.get("action"))
            if rule.get("action") != "deny":
                return "partial"
    return "allow"


def limits_applied(agent: Mapping[str, Any]) -> bool:
    """Resolved v1/v2 SKAZ agent: deny all tools except SKAZ's own, including unknown tools."""
    if agent.get("name") != SKAZ_AGENT or agent.get("mode") != "primary":
        return False
    v2 = "permissions" in agent
    tools = agent.get("tools", {} if v2 else None)
    raw_rules = agent.get("permissions" if v2 else "permission")
    if v2 and (agent.get("id") != SKAZ_AGENT or agent.get("hidden")):
        return False
    if not isinstance(tools, dict) or not isinstance(raw_rules, list):
        return False
    if any(value is not False for value in tools.values()):
        return False
    rules: list[dict[str, str]] = []
    for rule in raw_rules:
        if not isinstance(rule, dict):
            return False
        permission = rule.get("action" if v2 else "permission")
        pattern = rule.get("resource" if v2 else "pattern")
        action = rule.get("effect" if v2 else "action")
        if (not isinstance(permission, str) or not isinstance(pattern, str)
                or action not in ("allow", "deny", "ask")):
            return False
        rules.append({"permission": permission, "pattern": pattern, "action": action})
    # v2 omits the tools map. Require the pinned deny-all base, followed only by denials or
    # grants to the SKAZ namespace, to cover arbitrary other-server tools beyond finite probes.
    # v1 also appends external_directory grants for its internal output files (not a tool).
    base = next((i for i in reversed(range(len(rules)))
                 if rules[i] == {"permission": "*", "pattern": "*", "action": "deny"}), None)
    if v2 and (base is None or any(rule["action"] != "deny"
                                  and not rule["permission"].startswith(TOOL_PREFIX)
                                  for rule in rules[base + 1:])):
        return False
    probes = {*BUILTIN_TOOLS, *tools, "other_server_tool", MCP_SERVER_NAME, "x"}
    if any(_decision(rules, name) != "deny" for name in probes):
        return False
    return _decision(rules, f"{TOOL_PREFIX}search") == "allow"


def is_browser_login(provider: str, method: object) -> bool:
    return method in ("oauth", "chatgpt", "browser", "device") or (
        provider == "github-copilot" and method in (None, "")
    )


def parse_credentials(text: str, *, account_names: bool = False) -> tuple[str, ...]:
    """Provider names in ``opencode auth list`` (``●  Anthropic api`` …); never values (none are shown).

    Only the ``Credentials`` section counts: the ``Environment`` section lists keys of the
    environment, which SKAZ never passes.
    """
    text = _ANSI.sub("", text)
    if text.lstrip().startswith("["):
        try:
            providers = json.loads(text)
        except ValueError:
            return ()
        if not isinstance(providers, list):
            return ()
        names: list[str] = []
        for provider in providers:
            if not isinstance(provider, dict):
                continue
            connections = provider.get("connections")
            name = provider.get("id") or provider.get("name")
            if not isinstance(name, str) or not name or not isinstance(connections, list):
                continue
            for record in connections:
                if not isinstance(record, dict) or record.get("type") != "credential":
                    continue
                # CLI operations use the provider id. Settings distinguish ChatGPT
                # from an OpenAI API key even when both belong to that provider.
                browser = is_browser_login(name, record.get("method"))
                if account_names and name.casefold() == "openai" and browser:
                    names.append("chatgpt")
                else:
                    names.append(name)
        return tuple(dict.fromkeys(names))
    names = []
    for raw in text.splitlines():
        line = raw.strip().lstrip("┌│└●◆◇▲■•").strip()
        if not line or line.startswith("Credentials"):
            continue
        if line.startswith("Environment") or _COUNT.fullmatch(line):
            break
        stored = re.fullmatch(r"(.+?)\s{2,}.+\s+stored", line)
        if stored:
            names.append(stored[1].strip())
            continue
        name, _sep, kind = line.rpartition(" ")
        if kind in _CREDENTIAL_TYPES and name.strip():
            browser = account_names and name.strip().casefold() == "openai" and kind == "oauth"
            names.append("chatgpt" if browser else name.strip())
    return tuple(dict.fromkeys(names))


def parse_models(text: str) -> list[dict[str, Any]]:
    """v1 ``models --verbose`` JSON stream or v2 ``api model.list`` JSON envelope/array."""
    def valid(value: object) -> bool:
        return (isinstance(value, dict) and isinstance(value.get("id"), str)
                and isinstance(value.get("providerID"), str) and value.get("enabled") is not False)

    try:
        catalogue = json.loads(text)
    except ValueError:
        catalogue = None
    if isinstance(catalogue, dict) and "data" in catalogue:
        catalogue = catalogue["data"]
    if isinstance(catalogue, list):
        return [value for value in catalogue if valid(value)]
    decoder = json.JSONDecoder()
    models: list[dict[str, Any]] = []
    position = 0
    while True:
        start = text.find("{", position)
        if start < 0:
            return models
        try:
            value, end = decoder.raw_decode(text, start)
        except ValueError:
            position = start + 1
            continue
        position = end
        if isinstance(value, dict) and valid(value):
            models.append(value)


def provider_allowed(model_id: str, credentials: Sequence[str]) -> bool:
    """A model SKAZ may use: never OpenCode's free provider unless the user signed in to it."""
    provider = model_id.split("/", 1)[0]
    return provider != FREE_PROVIDER or any(name.casefold() == FREE_PROVIDER for name in credentials)


def free_tier(model: Mapping[str, Any]) -> bool:
    """OpenCode's own free models. OpenCode 1 answers with them only inside its app, so SKAZ does not list
    them; one chosen in a chat (BB's list) is sent, and OpenCode itself says whether it may be used."""
    if model.get("providerID") != FREE_PROVIDER:
        return False
    cost = model.get("cost")
    zero = isinstance(cost, Mapping) and not cost.get("input") and not cost.get("output")
    if isinstance(cost, list) and cost:
        zero = all(isinstance(c, Mapping) and not c.get("input") and not c.get("output") for c in cost)
    return zero or str(model.get("id", "")).endswith("-free")


def model_options(models: Sequence[Mapping[str, Any]], credentials: Sequence[str]) -> tuple[ModelOption, ...]:
    entries: list[tuple[str, str, tuple[str, ...], tuple[str, ...], bool | None]] = []
    for model in models:
        model_id = f"{model['providerID']}/{model['id']}"
        if not provider_allowed(model_id, credentials) or free_tier(model):
            continue
        variants = model.get("variants")
        efforts: tuple[str, ...] = ()
        if isinstance(variants, dict):
            efforts = tuple(key for key in variants if key != "default")
        elif isinstance(variants, list):
            efforts = tuple(item["id"] for item in variants if isinstance(item, Mapping)
                            and isinstance(item.get("id"), str) and item["id"] != "default")
        visual = parse_opencode_model_visual(model)
        entries.append((model_id, str(model.get("name") or model["id"]), efforts,
                        visual.input_modalities, visual.supports_image))
    names = [name for _id, name, _efforts, _modalities, _supports in entries]
    def label(model_id: str, name: str) -> str:
        return name if names.count(name) == 1 else f"{name} · {model_id.split('/', 1)[0]}"

    return tuple(
        ModelOption(model_id, label(model_id, name), efforts,
                    input_modalities=modalities, supports_image=supports)
        for model_id, name, efforts, modalities, supports in entries
    )


def opencode_prompt(turn: AgentTurn) -> str:
    """The prompt text (OpenCode takes the instructions as the agent prompt, not here).

    Stateless: today's ``render_prompt``. A new live session (``start``): ``agents.history.seed_prompt``
    — the one seed serializer (decision 13). A continued session: only the new message. ``/name``
    would run an OpenCode command; a request never is one.
    """
    plan = turn.session
    if plan is None:
        prompt = render_prompt(turn, include_instructions=False, include_schema=True)
    else:
        last = turn.messages[-1] if turn.messages else None
        if last is None or last.role != "user" or not last.content.strip():
            raise ValueError("A turn must end with a user message.")
        text = seed_prompt(turn.messages, turn.history_summary) if plan.mode == "start" else last.content
        if turn.response_schema is not None:
            schema = json.dumps(turn.response_schema, ensure_ascii=False, sort_keys=True)
            text = ("Reply with a single JSON value that matches this JSON Schema, and nothing else:\n"
                    f"{schema}\n\n{text}")
        prompt = text
    if prompt.lstrip().startswith("/"):
        prompt = f"Current request:\n{prompt}"
    return prompt


def run_config_text(instructions: str, *, mcp: Mapping[str, Any] | None = None,
                    tool_free: bool = False) -> str:
    """The per-run config file: the ``skaz`` agent's prompt, braces escaped (no ``{env:}``/``{file:}``)."""
    prompt = json.dumps(instructions, ensure_ascii=True).replace("{", "\\u007b").replace("}", "\\u007d")
    extra = ', "mcp": ' + json.dumps(mcp) if mcp is not None else ""
    if tool_free:
        # No MCP grant on a background job. Explicitly override the inherited skaz_* permission too.
        if mcp is not None:
            raise ValueError("A tool-free OpenCode run cannot register an MCP server.")
        prompt += ', "permission": {"*": "deny", "skaz_*": "deny"}, "tools": {"*": false, "skaz_*": false}'
    return '{"agent": {"' + SKAZ_AGENT + '": {"prompt": ' + prompt + "}}" + extra + "}\n"


_AUTH_MARKS = ("auth", "api key", "401", "unauthorized", "credential")
_LIMIT_MARKS = ("429", "rate limit", "rate-limit", "quota", "usage limit", "insufficient")
_NETWORK_MARKS = ("connection", "network", "timed out", "unreachable", "econn", "fetch failed")


def classify_error(text: str, code: int | None = None) -> tuple[FailureKind, str]:
    lowered = text.lower()
    if "free tier" in lowered and "within opencode" in lowered:
        return "other", FREE_TIER_NOTE
    if code == -32000 or any(mark in lowered for mark in _AUTH_MARKS):
        return "auth", "OpenCode's sign-in to the model provider didn't work. Sign in again from SKAZ."
    if any(mark in lowered for mark in _LIMIT_MARKS):
        return "limit", "The OpenCode model provider says the usage limit is reached."
    if any(mark in lowered for mark in _NETWORK_MARKS):
        return "network", "OpenCode couldn't reach its model provider. Check the internet connection."
    return "other", "OpenCode could not finish the answer."


def _config_option(options: object, option_id: str) -> Mapping[str, Any] | None:
    if not isinstance(options, list):
        return None
    for option in options:
        if isinstance(option, dict) and option.get("id") == option_id:
            return option
    return None


def _values(option: Mapping[str, Any] | None) -> list[str]:
    if option is None:
        return []
    out: list[str] = []
    for item in option.get("options") or []:
        if isinstance(item, dict) and isinstance(item.get("value"), str):
            out.append(item["value"])
        elif isinstance(item, dict) and isinstance(item.get("options"), list):  # grouped select
            out.extend(str(inner["value"]) for inner in item["options"]
                       if isinstance(inner, dict) and isinstance(inner.get("value"), str))
    return out


def _granted_tool(raw: str, granted: frozenset[str]) -> str | None:
    """ACP may label a SKAZ tool by its announced name or its server-qualified name.

    Only accept an unambiguous match to an actual per-turn grant. Never accept a
    bare non-SKAZ name, even if its spelling also occurs in the local tool list.
    """
    if not raw.startswith(TOOL_PREFIX) or raw == TOOL_PREFIX:
        return None
    local = raw[len(TOOL_PREFIX):]
    if local in granted:
        return None if raw in granted else local
    return raw if raw in granted else None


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
    if isinstance(raw, dict) and isinstance(raw.get("output"), str):
        return str(raw["output"])
    return raw if isinstance(raw, str) else (json.dumps(raw, ensure_ascii=False) if raw is not None else "")


def _reject(params: Mapping[str, Any]) -> dict[str, Any]:
    for kind in ("reject_once", "reject_always"):
        for option in params.get("options") or []:
            if isinstance(option, dict) and option.get("kind") == kind and option.get("optionId"):
                return {"outcome": {"outcome": "selected", "optionId": option["optionId"]}}
    return {"outcome": {"outcome": "cancelled"}}


async def _requests(method: str, params: Mapping[str, Any]) -> dict[str, Any]:
    """OpenCode's own requests: permission prompts are rejected; fs/terminal are not offered."""
    if method == "session/request_permission":
        refused("opencode", "permission")
        return _reject(params)
    refused("opencode", method)
    raise AcpError(METHOD_NOT_FOUND, OUTSIDE)


def locate_opencode(name: str = "opencode", *, home: Path | None = None) -> Located | None:
    """The usual lookup, then the official installer's own folder ``~/.opencode/bin``."""
    found = locate(name)
    if found is not None:
        return found
    base_home = home or Path.home()
    if sys.platform == "win32":
        local_app_data = Path(os.environ.get("LOCALAPPDATA") or (base_home / "AppData" / "Local"))
        candidates = (
            base_home / ".opencode" / "bin" / f"{name}.exe",
            local_app_data / "Programs" / "ai.opencode.desktop" / "resources" / f"{name}-cli.exe",
        )
        for candidate in candidates:
            if candidate.is_file():
                return Located(candidate, str(candidate.parent))
        return None
    binary = base_home / ".opencode" / "bin" / name
    if binary.is_file() and os.access(binary, os.X_OK):
        path = [str(binary.parent), "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
        return Located(binary, os.pathsep.join(path))
    return None


@dataclass
class _ActiveRun:
    process: asyncio.subprocess.Process | None = None
    connection: AcpConnection | None = None
    session_id: str | None = None
    #: The session goes to the post-run delete (stateless runs; a new chat session until handed over).
    forget: bool = False
    cancel: asyncio.Event = field(default_factory=asyncio.Event)


class _Refused(Exception):
    def __init__(self, failure: Failed) -> None:
        super().__init__(failure.message)
        self.failure = failure


@dataclass(frozen=True)
class _Facts:
    version: Version | None
    limits: bool


class OpenCodeEngine:
    def __init__(self, data_dir: Path, *, mcp: McpAccessProvider | None = None,
                 locate_cli: LocateFn | None = None, launcher: TerminalLauncher | None = None,
                 user_home: Path | None = None, start_timeout_s: float = 120.0,
                 status_timeout_s: float = 30.0, interrupt_grace_s: float = 5.0,
                 native_account: Callable[[str | None], Awaitable[str | None]] | None = None,
                 refuse_route: Callable[[str | None], str | None] | None = None) -> None:
        self.root = ensure_private_folder(data_dir / "agents" / "opencode", home=user_home)
        self.home = self.root / "home"
        self.config_home = self.root / "config"
        self.data_home = self.root / "data"
        self.agents_dir = data_dir / "agents"
        self.cache_home = self.root / "cache"
        self.state_home = self.root / "state"
        # Older SKAZ versions linked OpenCode's refresh locks into the user's state folder.
        # Leave the link and its target untouched. Match electron/bbOpenCodeService.ts.
        if (self.state_home / "opencode" / "locks").is_symlink():
            self.state_home = self.root / "state-private"
        self.tmp = self.root / "tmp"
        self.runs_dir = self.root / "runs"
        #: N6: the stable folder of every live chat session and the run configs they started with.
        self.chat_dir = self.root / "chat"
        self.sessions_dir = self.root / "sessions"
        self.policy_file = self.config_home / "opencode" / "opencode.json"
        self.history_file = self.root / HISTORY_FILE
        self.mcp = mcp
        self._refuse_route = refuse_route
        self._native_account = native_account
        self._locate = locate_cli or profile_locator(
            data_dir, lambda name: locate_opencode(name, home=user_home),
        )
        self._launcher = launcher or TerminalLauncher(data_dir / "agents" / "launch")
        self._start_timeout = start_timeout_s
        self._status_timeout = status_timeout_s
        self._grace = interrupt_grace_s
        self._runs: dict[str, _ActiveRun] = {}
        self._facts: dict[tuple[str, float], _Facts] = {}
        self._history_tasks: set[asyncio.Task[None]] = set()
        self.current_model: str | None = None
        self._transport_probe: AdapterTransportProbe | None = None

    @property
    def id(self) -> EngineId:
        return "opencode"

    @property
    def sessions(self) -> SessionSupport:
        return OPENCODE_SESSIONS

    async def delete_session(self, session_id: str) -> None:
        """N6: delete a chat's live session (``opencode session delete <id>`` in SKAZ's OpenCode folder,
        "Session not found" = already gone) and the run config it was kept with. Raises when OpenCode
        kept it (the caller retries later)."""
        located = self._locate("opencode")
        if located is None:
            raise SessionDeleteDeferred(NOT_INSTALLED)  # not an attempt: tried again later
        await self._read_facts(located)
        code, out = await disk_call(self._delete_sync, located, session_id)
        if code != 0 and SESSION_NOT_FOUND not in out:
            raise RuntimeError(f"OpenCode did not delete the session (exit {code}).")
        self.forget_session(session_id)

    def forget_session(self, session_id: str) -> None:
        """SKAZ's own traces of a chat session: its kept instructions and its post-run delete entry
        (after a deletion, or when SKAZ gave the session up)."""
        kept = self._kept_config(session_id)
        if kept is not None:
            kept.unlink(missing_ok=True)
        history = self._read_history()
        if history.pop(session_id, None) is not None:
            self._write_history(history)

    async def sweep_sessions(self, known: Callable[[str], bool]) -> None:
        """App start: a kept chat session no chat holds and no deletion waits for (SKAZ quit between
        the handover and the record) is deleted from OpenCode's store like a run's leftover (retried
        with them) and its kept instructions go. One changed within ``SWEEP_MIN_AGE_S``, or one a run
        holds now, is left for the next start."""
        if not self.sessions_dir.is_dir():
            return
        active = {run.session_id for run in self._runs.values()}
        cutoff = time.time() - SWEEP_MIN_AGE_S
        orphans: list[str] = []
        for entry in sorted(self.sessions_dir.glob("*.json")):
            session_id = entry.stem
            if not _SESSION_ID.fullmatch(session_id) or known(session_id) or session_id in active:
                continue
            try:
                if entry.stat().st_mtime >= cutoff:
                    continue
            except OSError:
                continue
            orphans.append(session_id)
        for session_id in orphans:
            self._remember(session_id)  # stays on the post-run delete list until OpenCode lets it go
            kept = self._kept_config(session_id)
            if kept is not None:
                kept.unlink(missing_ok=True)
        if orphans:
            await self._forget(orphans)

    def _kept_config(self, session_id: str) -> Path | None:
        """Where a live chat session's run config is kept (``None`` for an id unfit as a file name)."""
        return self.sessions_dir / f"{session_id}.json" if _SESSION_ID.fullmatch(session_id) else None

    def _keep(self, session_id: str, run_config: Path) -> None:
        """A chat's session is SKAZ's chat store's from now on: its instructions are kept for the
        answers to come and it leaves the post-run delete list."""
        kept = self._kept_config(session_id)
        if kept is None:
            raise ValueError("OpenCode replied in an unexpected format.")
        self.sessions_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        temporary = kept.with_suffix(".tmp")
        config = json.loads(run_config.read_text(encoding="utf-8"))
        # MCP grants are per turn. Keep only the session's original instructions, never its token.
        temporary.write_text(run_config_text(config["agent"][SKAZ_AGENT]["prompt"]), encoding="utf-8")
        temporary.chmod(0o600)
        os.replace(temporary, kept)
        history = self._read_history()
        if history.pop(session_id, None) is not None:
            self._write_history(history)

    # -- folder and environment ----------------------------------------------

    def _validate_profile(self) -> None:
        data = self.data_home / "opencode"
        paths = (self.agents_dir, self.root, self.home, self.root / "keys", self.config_home,
                 self.policy_file.parent, self.policy_file, self.policy_file.with_suffix(".tmp"),
                 self.data_home, data, data / "auth.json", data / "opencode.db", self.state_home,
                 self.state_home / "opencode", self.state_home / "opencode/locks", self.cache_home,
                 self.tmp, self.runs_dir)
        if self.root != self.agents_dir.resolve() / "opencode" or any(path.is_symlink() for path in paths):
            raise OSError("Redirected OpenCode profile.")

    def _managed_providers(self) -> dict[str, Any]:
        # Only provider overrides belong in the pinned policy. OPENCODE_CONFIG is reserved
        # for per-run instructions and MCP access, including when resuming a session.
        self._validate_profile()
        account_file = self.root / "accounts.json"
        if account_file.is_symlink():
            raise OSError("Redirected OpenCode account settings.")
        try:
            config = json.loads(account_file.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        except ValueError:
            raise OSError("Invalid OpenCode accounts file.") from None
        providers = config.get("provider", {}) if isinstance(config, dict) else None
        if not isinstance(providers, dict):
            raise OSError("Invalid OpenCode account settings.")
        return providers

    def prepare(self) -> None:
        """Create SKAZ's OpenCode folder and (re)write the pinned policy."""
        self._validate_profile()
        for folder in (self.home, self.config_home, self.data_home, self.cache_home, self.state_home,
                       self.tmp, self.runs_dir, self.policy_file.parent):
            folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        temporary = self.policy_file.with_suffix(".tmp")
        providers = self._managed_providers()
        policy = {**OPENCODE_POLICY, "provider": providers} if providers else OPENCODE_POLICY
        temporary.write_text(json.dumps(policy, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        os.replace(temporary, self.policy_file)

    def environment(self, located: Located, *, run_config: Path | None = None) -> dict[str, str]:
        self._validate_profile()
        env = base_env(located.path, self.home)
        env["TMPDIR"] = str(self.tmp)
        env["XDG_CONFIG_HOME"] = str(self.config_home)
        env["XDG_DATA_HOME"] = str(self.data_home)
        env["XDG_CACHE_HOME"] = str(self.cache_home)
        env["XDG_STATE_HOME"] = str(self.state_home)
        env.update(OPENCODE_FLAGS)
        # Applied after every config file (``config.ts``: ``OPENCODE_PERMISSION`` merged last).
        env["OPENCODE_PERMISSION"] = json.dumps(DENY_ALL)
        if run_config is not None:
            env["OPENCODE_CONFIG"] = str(run_config)
        return env

    def reset_cache(self) -> None:
        self._facts.clear()

    @staticmethod
    def _key(located: Located) -> tuple[str, float]:
        try:
            stamp = located.binary.stat().st_mtime
        except OSError:
            stamp = 0.0
        return (str(located.binary), stamp)

    async def _cli(
        self, located: Located, *args: str, timeout: float | None = None, metadata: bool = False,
    ) -> tuple[int, str]:
        if not metadata or not self.root.is_dir():
            self.prepare()
        # A browser sign-in may have created OpenCode state before its first run from Python.
        cwd = self.root if metadata and not self.home.is_dir() else self.home
        out = await run_capture([str(located.binary), *args], env=self.environment(located), cwd=cwd,
                                timeout=timeout or self._status_timeout)
        return out.returncode, out.stdout

    async def _read_facts(self, located: Located) -> _Facts:
        key = self._key(located)
        if key in self._facts:
            return self._facts[key]
        code, out = await self._cli(located, "--version")
        version = parse_opencode_version(out) if code == 0 else None
        if version is None:
            return _Facts(None, False)  # never remembered: asked again next time
        limits = False
        if version >= MIN_OPENCODE_VERSION:
            args = ("debug", "agents", "--standalone") if version >= OPENCODE_V2 else (
                "debug", "agent", SKAZ_AGENT)
            code, out = await self._cli(located, *args)
            try:
                agent = json.loads(out) if code == 0 else None
            except ValueError:
                agent = None
            if version >= OPENCODE_V2:
                agents = agent if isinstance(agent, list) else []
                skaz = [a for a in agents if isinstance(a, dict) and a.get("id") == SKAZ_AGENT]
                limits = len(skaz) == 1 and limits_applied(skaz[0]) and all(
                    isinstance(a, dict) and (a.get("id") == SKAZ_AGENT or a.get("hidden")
                                            or a.get("mode") not in ("primary", "subagent"))
                    for a in agents)
            else:
                limits = isinstance(agent, dict) and limits_applied(agent)
            if not limits:
                logger.warning("OpenCode %s did not show SKAZ's tool limits (exit %s).",
                               dotted(version), code)
        facts = _Facts(version, limits)
        self._facts[key] = facts
        return facts

    async def _standalone(self, located: Located, *, metadata: bool = False) -> tuple[str, ...]:
        """v2's short CLI commands must not leave a service daemon behind; ACP has no such flag."""
        if metadata and self._key(located) not in self._facts:
            # Checking credentials needs just the version, never "debug agents" or a policy rewrite.
            code, out = await self._cli(located, "--version", metadata=True)
            version = parse_opencode_version(out) if code == 0 else None
        else:
            version = (await self._read_facts(located)).version
        if version is None:
            raise ValueError(UNREADABLE_NOTE)
        return ("--standalone",) if version >= OPENCODE_V2 else ()

    async def stored_credentials(self, *, account_names: bool = False) -> tuple[str, ...]:
        """Names of the providers signed in in SKAZ's OpenCode folder (``opencode auth list``)."""
        located = self._locate("opencode")
        if located is None:
            return ()
        standalone = await self._standalone(located, metadata=True)
        format_args = ("--format", "json") if standalone else ()
        code, out = await self._cli(located, "auth", "list", *format_args, *standalone, metadata=True)
        return parse_credentials(out, account_names=account_names) if code == 0 else ()

    async def connections(self) -> list[dict[str, Any]] | None:
        """``auth list --format json`` (v2): integrations with their connections, the active one first.

        ``None`` before v2. OpenCode prints ids, labels and methods here, never a key.
        """
        located = self._locate("opencode")
        if located is None:
            return None
        # A device sign-in or a CLI command in a different process can change the selected
        # account immediately. Never treat a recent snapshot as authority for a new request.
        standalone = await self._standalone(located, metadata=True)
        if not standalone:
            return None
        code, out = await self._cli(located, "auth", "list", "--format", "json", *standalone, metadata=True)
        try:
            data = json.loads(_ANSI.sub("", out)) if code == 0 else None
        except ValueError:
            data = None
        if not isinstance(data, list):
            raise OSError("OpenCode could not list its accounts.")
        return [item for item in data if isinstance(item, dict)]

    async def change_credentials(self, *args: str, stdin: bytes | None = None) -> None:
        """``auth import|switch|logout`` (v2). The output is never forwarded: it may echo the input."""
        located = self._locate("opencode")
        if located is None:
            raise FileNotFoundError(NOT_INSTALLED)
        standalone = await self._standalone(located)
        if not standalone:
            raise OSError("This OpenCode version cannot change its accounts from SKAZ.")
        self.prepare()
        out = await run_capture([str(located.binary), "auth", *args, *standalone],
                                env=self.environment(located), cwd=self.home,
                                timeout=self._status_timeout, stdin=stdin)
        if out.returncode != 0:
            raise OSError("OpenCode could not change its accounts.")

    async def credentials(self) -> tuple[str, ...]:
        managed = self._managed_providers()
        stored = await self.stored_credentials()
        return tuple(dict.fromkeys((*managed, *stored)))

    # -- status ---------------------------------------------------------------

    async def status(self) -> EngineStatus:
        located = self._locate("opencode")
        if located is None:
            return EngineStatus("opencode", installed=False, reason=NOT_INSTALLED)
        try:
            facts = await self._read_facts(located)
        except (OSError, TimeoutError):
            return EngineStatus("opencode", installed=True, reason=RUN_FAIL_NOTE)
        if facts.version is None:
            return EngineStatus("opencode", installed=True, reason=UNREADABLE_NOTE)
        shown = dotted(facts.version)
        if facts.version < MIN_OPENCODE_VERSION:
            return EngineStatus("opencode", installed=True, version=shown, incompatible=True,
                                reason=(f"OpenCode {shown} is outdated — version "
                                        f"{dotted(MIN_OPENCODE_VERSION)} or newer is required. Update it."))
        if not facts.limits:
            return EngineStatus("opencode", installed=True, version=shown, incompatible=True,
                                reason=LIMITS_NOT_APPLIED)
        try:
            signed_in = bool(await self.credentials())
        except (OSError, TimeoutError):
            return EngineStatus("opencode", installed=True, reason=RUN_FAIL_NOTE)
        return EngineStatus("opencode", installed=True, version=shown, signed_in=signed_in,
                            reason=None if signed_in else NO_PROVIDER)

    async def probe_visual_transport(self) -> AdapterTransportProbe:
        """Return ACP ``promptCapabilities.image`` from the latest or fresh ``initialize`` handshake."""
        if self._transport_probe is not None:
            return self._transport_probe
        located = self._locate("opencode")
        if located is None:
            return AdapterTransportProbe(
                engine="opencode", transport_supports_image=False, reason=NOT_INSTALLED,
            )
        status = await self.status()
        if not status.ready:
            return AdapterTransportProbe(
                engine="opencode",
                transport_supports_image=False,
                reason=status.reason or "OpenCode is not ready.",
            )
        self.prepare()
        work = self.runs_dir / f"vprobe-{uuid.uuid4().hex}"
        work.mkdir(mode=0o700, parents=True, exist_ok=True)
        run_config = work / "skaz-run.json"
        run_config.write_text(run_config_text("Capability probe."), encoding="utf-8")
        try:
            async with self._acp(located, work, run_config, _ActiveRun()) as (_connection, initialized):
                return parse_acp_transport_probe("opencode", initialized)
        except (_Refused, AcpError, AcpClosed, TimeoutError, OSError):
            return AdapterTransportProbe(
                engine="opencode",
                transport_supports_image=False,
                reason="SKAZ couldn't verify OpenCode ACP image capability.",
            )
        finally:
            shutil.rmtree(work, ignore_errors=True)

    async def models(self) -> Sequence[ModelOption]:
        """OpenCode's catalogue for the providers signed in in SKAZ's folder, with their efforts."""
        located = self._locate("opencode")
        if located is None:
            return ()
        credentials = await self.credentials()
        if not credentials:
            return ()
        standalone = await self._standalone(located)
        args = ("api", "model.list", *standalone) if standalone else ("models", "--verbose")
        code, out = await self._cli(located, *args, timeout=max(self._status_timeout, 60.0))
        models = parse_models(out) if code == 0 else []
        if standalone and not models:
            models = parse_models(await self._served_catalogue(located))
        elif code != 0:
            return ()
        return model_options(models, credentials)

    async def _served_catalogue(self, located: Located) -> str:
        """``model.list`` of one private ``opencode serve``, read once its plugins have loaded.

        Every ``opencode api`` call starts a fresh server and asks it at once, before the plugins that
        bring the providers have loaded, so 2.4.5 lists no model there. ``opencode models`` waits for
        ``plugin.list`` first but prints ids only, without the variants SKAZ needs as efforts.
        The server listens on 127.0.0.1 with a one-time password and is stopped right after.
        """
        self.prepare()
        password = secrets.token_urlsafe(32)
        argv = [str(located.binary), "serve", "--hostname", "127.0.0.1", "--port", "0"]
        refuse_sudo(argv)
        env = {**self.environment(located), "OPENCODE_SERVER_PASSWORD": password}
        process = await asyncio.create_subprocess_exec(
            *argv, cwd=str(self.home), env=env,
            start_new_session=True, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        CHILDREN.add(process, group=True)
        loop = asyncio.get_running_loop()
        quiet = _CATALOGUE_READ.set(True)
        try:
            async with asyncio.timeout(max(self._status_timeout, 60.0)):
                assert process.stdout is not None
                url = None
                while url is None:
                    line = await process.stdout.readline()
                    if not line:
                        return ""
                    match = _LISTENING.search(line.decode("utf-8", "replace"))
                    url = match.group(0) if match else None
                async with httpx.AsyncClient(base_url=url, auth=("opencode", password), trust_env=False,
                                             timeout=10.0) as client:
                    settled = loop.time() + PLUGIN_SETTLE_S
                    while True:
                        plugins = (await client.get("/api/plugin")).raise_for_status().json()
                        if (isinstance(plugins, dict) and plugins.get("data")) or loop.time() >= settled:
                            break
                        await asyncio.sleep(PLUGIN_POLL_S)
                    return (await client.get("/api/model")).raise_for_status().text
        except (TimeoutError, OSError, ValueError, httpx.HTTPError) as error:
            logger.warning("OpenCode's own server didn't list its models: %s", type(error).__name__)
            return ""
        finally:
            _CATALOGUE_READ.reset(quiet)
            if process.returncode is None:
                kill_group(process.pid, signal.SIGTERM)
                try:
                    await asyncio.wait_for(process.wait(), 3)
                except TimeoutError:
                    kill_group(process.pid)
                    await process.wait()
            CHILDREN.discard(process)

    async def login(self) -> None:
        """Open ``opencode auth login`` for SKAZ's OpenCode folder in Terminal (SKAZ sees nothing)."""
        located = self._locate("opencode")
        if located is None:
            raise FileNotFoundError(NOT_INSTALLED)
        self.prepare()
        env = self.environment(located)
        shown = {key: env[key] for key in SHOWN_ENV if key in env}
        standalone = await self._standalone(located)
        await self._launcher.open(SIGN_IN_NAME, SIGN_IN_TITLE,
                                  [str(located.binary), "auth", "login", *standalone], shown,
                                  agent="OpenCode")

    def login_progress(self) -> Literal["waiting", "done", "failed"] | None:
        """The sign-in window SKAZ opened: still open, finished, or stopped (``None``: never opened)."""
        return terminal_progress(self._launcher, SIGN_IN_NAME)

    async def _remove_stored(self, provider: str | None, *, oauth_only: bool) -> None:
        """v2 removes one stored credential at a time and needs its id without a terminal."""
        stored: list[tuple[str, str]] = []
        for item in await self.connections() or []:
            name = item.get("id")
            if not isinstance(name, str) or provider not in (None, name):
                continue
            for connection in item.get("connections") or []:
                if not isinstance(connection, dict) or connection.get("type") != "credential":
                    continue
                if oauth_only and not is_browser_login(name, connection.get("method")):
                    continue
                ident = connection.get("id")
                if not isinstance(ident, str) or not ident:
                    raise ValueError("OpenCode could not identify the account.")
                stored.append((name, ident))
        if provider is not None and oauth_only and len(stored) > 1:
            raise ValueError("Choose the sign-in to remove in OpenCode.")
        for name, ident in stored:
            await self.change_credentials("logout", name, ident)

    async def logout_provider(self, provider: str) -> None:
        located = self._locate("opencode")
        if located is None:
            raise FileNotFoundError(NOT_INSTALLED)
        standalone = await self._standalone(located)
        if standalone:
            await self._remove_stored(provider, oauth_only=True)
            return
        raise ValueError("This OpenCode version cannot identify one sign-in. Disconnect without signing out.")

    async def logout(self) -> None:
        """Sign out of every provider stored in SKAZ's own OpenCode folder (XDG_DATA_HOME is SKAZ's:
        OpenCode outside SKAZ keeps its sign-ins). v1: ``auth logout <provider>`` (1.17.18, exit 0);
        v2: ``auth logout <provider> <credential id>``."""
        if await self.connections() is not None:
            await self._remove_stored(None, oauth_only=False)
        else:
            located = self._locate("opencode")
            if located is None:
                raise FileNotFoundError(NOT_INSTALLED)
            for name in await self.stored_credentials():
                code, _out = await self._cli(located, "auth", "logout", name)
                if code != 0:
                    raise ValueError("OpenCode couldn't sign out of the selected provider.")
        self._facts.clear()

    # -- SKAZ conversations in OpenCode's session store -------------------------

    def _read_history(self) -> dict[str, int]:
        try:
            raw = json.loads(self.history_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        sessions = raw.get("sessions") if isinstance(raw, dict) else None
        return {str(k): int(v) for k, v in sessions.items()} if isinstance(sessions, dict) else {}

    def _write_history(self, sessions: Mapping[str, int]) -> None:
        self.history_file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        temporary = self.history_file.with_suffix(".tmp")
        temporary.write_text(json.dumps({"sessions": dict(sessions)}) + "\n", encoding="utf-8")
        os.replace(temporary, self.history_file)

    def pending_history(self) -> list[str]:
        return list(self._read_history())

    def _remember(self, session_id: str) -> None:
        self._write_history({**self._read_history(), session_id: 0})

    def _delete_sync(self, located: Located, session_id: str) -> tuple[int, str]:
        """``opencode session delete <id>`` in a worker thread (cancel-safe, unlike ``run_capture``):
        exit code and output (read only for "Session not found"; never logged)."""
        argv = [str(located.binary), "session", "delete", session_id]
        facts = self._facts.get(self._key(located))
        if facts is None or facts.version is None:
            raise ValueError(UNREADABLE_NOTE)
        if facts.version >= OPENCODE_V2:
            argv.append("--standalone")
        refuse_sudo(argv)
        process = subprocess.Popen(argv, env=self.environment(located), cwd=str(self.home),
                                   start_new_session=True, stdin=subprocess.DEVNULL,
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        CHILDREN.add(process, group=True)
        try:
            out, _ = process.communicate(timeout=self._status_timeout)
        except subprocess.TimeoutExpired:
            kill_group(process.pid)
            out, _ = process.communicate()
        finally:
            if process.returncode is not None:
                CHILDREN.discard(process)
        return process.returncode, out.decode(errors="replace")

    async def _forget(self, session_ids: Sequence[str]) -> None:
        located = self._locate("opencode")
        if located is None:
            return
        done: set[str] = set()
        tries = self._read_history()
        for session_id in session_ids:
            try:
                await self._read_facts(located)
                code, out = await disk_call(self._delete_sync, located, session_id)
            except (OSError, TimeoutError, ValueError, subprocess.SubprocessError):
                code, out = 1, ""
            if code == 0 or SESSION_NOT_FOUND in out:
                done.add(session_id)
                continue
            tries[session_id] = tries.get(session_id, 0) + 1
            if tries[session_id] >= MAX_DELETE_ATTEMPTS:
                logger.warning("Giving up deleting OpenCode session %s after %d attempts", session_id,
                               tries[session_id])
                done.add(session_id)
        current = self._read_history()
        self._write_history({key: tries.get(key, value) for key, value in current.items() if key not in done})

    def sweep_at_start(self) -> bool:
        """App start: delete what earlier runs left in OpenCode's store (a quit mid-answer)."""
        pending = [item for item in self.pending_history()
                   if item not in {active.session_id for active in self._runs.values()}]
        if not pending:
            return False
        self._in_background(self._forget(pending))
        return True

    def _in_background(self, work: Coroutine[Any, Any, None]) -> None:
        task = asyncio.create_task(work, name="opencode-history")
        self._history_tasks.add(task)
        task.add_done_callback(self._history_tasks.discard)

    async def settle_history(self) -> None:
        while self._history_tasks:
            await asyncio.gather(*list(self._history_tasks), return_exceptions=True)

    # -- ACP process ------------------------------------------------------------

    @contextlib.asynccontextmanager
    async def _acp(self, located: Located, work: Path, run_config: Path,
                   active: _ActiveRun) -> AsyncIterator[tuple[AcpConnection, dict[str, Any]]]:
        self.prepare()
        argv = [str(located.binary), "acp"]
        refuse_sudo(argv)
        process = await asyncio.create_subprocess_exec(
            *argv, cwd=str(work), env=self.environment(located, run_config=run_config),
            start_new_session=True,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            limit=NDJSON_MAX_FRAME_BYTES,
        )
        CHILDREN.add(process, group=True)
        active.process = process
        assert process.stdin is not None and process.stdout is not None and process.stderr is not None
        tail: deque[str] = deque(maxlen=40)
        drain = asyncio.create_task(_drain(process.stderr, tail))
        connection = AcpConnection(process.stdout, process.stdin, on_request=_requests)
        active.connection = connection
        try:
            try:
                initialized = await connection.request("initialize", {
                    "protocolVersion": PROTOCOL_VERSION,
                    "clientCapabilities": {"fs": {"readTextFile": False, "writeTextFile": False},
                                           "terminal": False},
                    "clientInfo": {"name": "skaz", "title": "SKAZ", "version": "1"},
                }, timeout=self._start_timeout)
            except TimeoutError as error:
                raise _Refused(Failed("", "other", "OpenCode took too long to start. Try again.")) from error
            except (AcpClosed, AcpError) as error:
                raise _Refused(Failed("", "other", "OpenCode stopped while starting.")) from error
            self._transport_probe = parse_acp_transport_probe("opencode", initialized)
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

    # -- run --------------------------------------------------------------------

    def run(self, turn: AgentTurn) -> AsyncIterator[AgentEvent]:
        # The id is taken at the stream's first step (C-16): a stream that is never iterated has no
        # frame to finalize, so taking it here would keep it forever.
        return self._events(turn)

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

    async def _events(self, turn: AgentTurn) -> AsyncIterator[AgentEvent]:
        run_id = turn.run_id
        if run_id in self._runs:  # a deterministic refusal, as Codex's: never sent, not worth a retry
            yield Failed(run_id, "other", "This answer is already running.", unsent=True)
            return
        active = _ActiveRun()
        self._runs[run_id] = active
        work = self.runs_dir / uuid.uuid4().hex
        granted = False
        try:
            if turn.tools and self.mcp is None:
                yield Failed(run_id, "other", NO_TOOL_ACCESS)
                return
            located = self._locate("opencode")
            if located is None:
                yield Failed(run_id, "incompatible", NOT_INSTALLED)
                return
            facts = await self._read_facts(located)
            if facts.version is None or facts.version < MIN_OPENCODE_VERSION:
                yield Failed(run_id, "incompatible", f"This OpenCode version can't be used. Update to "
                                                     f"{dotted(MIN_OPENCODE_VERSION)} or newer.")
                return
            if not facts.limits:
                yield Failed(run_id, "incompatible", LIMITS_NOT_APPLIED)
                return
            credentials = await self.credentials()
            if not credentials:
                yield Failed(run_id, "auth", NO_PROVIDER)
                return
            plan = turn.session
            prompt = opencode_prompt(turn)
            self.prepare()
            work.mkdir(mode=0o700, parents=True, exist_ok=True)
            if plan is not None and plan.mode != "start":
                # A continued session runs under the instructions it started with (rule 1 of N6 §2).
                kept = self._kept_config(plan.session_id or "")
                if plan.mode == "revert" or kept is None or not kept.is_file():
                    yield Failed(run_id, "other", SESSION_LOST, unsent=True, session_lost=True)
                    return
                run_config = kept
            else:
                run_config = work / "skaz-run.json"
                instructions = turn.instructions.strip() or "Answer the request."
                config_text = run_config_text(instructions, tool_free=plan is None and not turn.tools)
                run_config.write_text(config_text, encoding="utf-8")
            folder = work
            if plan is not None:
                folder = self.chat_dir  # one stable folder for every chat session (its ``directory``)
                folder.mkdir(mode=0o700, parents=True, exist_ok=True)
            servers: list[dict[str, Any]] = []
            if turn.tools:
                assert self.mcp is not None
                access = self.mcp.grant(run_id, turn.tools)
                granted = True
                servers.append({"type": "http", "name": MCP_SERVER_NAME, "url": access.url,
                                "headers": [{"name": "Authorization", "value": f"Bearer {access.token}"}]})
                if facts.version >= OPENCODE_V2:
                    # ACP's mcpServers schema drops codemode. Set it in OPENCODE_CONFIG instead,
                    # before OpenCode's codemode defaults plugin can hide SKAZ tools behind execute.
                    config = json.loads(run_config.read_text(encoding="utf-8"))
                    run_config = work / "skaz-run.json"
                    run_config.write_text(run_config_text(config["agent"][SKAZ_AGENT]["prompt"], mcp={
                        MCP_SERVER_NAME: {"type": "remote", "url": access.url,
                                          "headers": {"Authorization": f"Bearer {access.token}"},
                                          "oauth": False, "codemode": False},
                    }), encoding="utf-8")
                    run_config.chmod(0o600)
            async with self._acp(located, folder, run_config, active) as (connection, initialized):
                events = self._session(turn, prompt, servers, folder, run_config, credentials, connection,
                                       active, initialized=initialized)
                async for event in events:
                    yield event
        except _Refused as refusal:
            failure = refusal.failure
            stopped = active.cancel.is_set()
            yield Failed(run_id, "cancelled" if stopped else failure.kind,
                         "The answer was stopped." if stopped else failure.message,
                         unsent=failure.unsent and not stopped,
                         permanent=failure.permanent and not stopped,
                         session_lost=failure.session_lost and not stopped)
        except (OSError, TimeoutError) as error:
            logger.warning("OpenCode run %s couldn't start: %s", run_id, type(error).__name__)
            yield Failed(run_id, "other", "SKAZ couldn't start OpenCode.")
        except ValueError as error:
            yield Failed(run_id, "other", str(error))
        finally:
            self._runs.pop(run_id, None)
            if granted and self.mcp is not None:
                self.mcp.revoke(run_id)
            shutil.rmtree(work, ignore_errors=True)
            if active.session_id and active.forget:  # the ACP process has ended here
                self._in_background(self._forget([active.session_id]))

    async def _session(self, turn: AgentTurn, prompt: str, servers: list[dict[str, Any]], work: Path,
                       run_config: Path, credentials: Sequence[str], connection: AcpConnection,
                       active: _ActiveRun, *,
                       initialized: Mapping[str, Any] | None = None) -> AsyncIterator[AgentEvent]:
        run_id = turn.run_id
        plan = turn.session
        if plan is not None and plan.mode != "start" and plan.session_id:
            session = await self._resume(run_id, plan.session_id, servers, work, connection)
            session_id = plan.session_id
            active.session_id = session_id
        else:
            try:
                session = await connection.request("session/new", {"cwd": str(work), "mcpServers": servers},
                                                   timeout=self._start_timeout)
            except AcpError as error:
                kind, message = classify_error(error.details(), error.code)
                raise _Refused(Failed(run_id, kind, message)) from error
            except (AcpClosed, TimeoutError) as error:
                raise _Refused(Failed(run_id, "other", "OpenCode stopped while starting.")) from error
            session_id = str(session.get("sessionId") or "")
            active.session_id = session_id or None
            if session_id:
                active.forget = True
                self._remember(session_id)  # OpenCode stores the session from ``session/new`` on
        options = session.get("configOptions")
        mode = _config_option(options, "mode")
        if mode is None or mode.get("currentValue") != SKAZ_AGENT:
            raise _Refused(Failed(run_id, "incompatible", MODE_NOT_VERIFIED, unsent=True))
        await self._select(turn, options, credentials, session_id, connection)
        if active.cancel.is_set():
            yield Failed(run_id, "cancelled", "The answer was stopped.")
            return
        if plan is not None:
            if not session_id:
                raise _Refused(Failed(run_id, "incompatible", "OpenCode replied in an unexpected format."))
            if plan.mode == "start":
                # The chat's store holds the session from here (``SessionBound`` is recorded at once):
                # its instructions are kept and it leaves the post-run delete.
                self._keep(session_id, run_config)
                active.forget = False
            yield SessionBound(run_id, session_id, f"turn-{uuid.uuid4().hex}")
        if turn.visuals:
            probe = parse_acp_transport_probe("opencode", initialized)
            if probe.transport_supports_image is not True:
                raise _Refused(
                    Failed(
                        run_id,
                        "incompatible",
                        probe.reason or "OpenCode ACP transport does not support images.",
                        unsent=True,
                    )
                )
            try:
                prompt_blocks = await disk_call(
                    build_acp_prompt_blocks,
                    prompt,
                    turn.visuals,
                    engine="opencode",
                    model_id=turn.model,
                    session_id=session_id,
                )
            except (VisualAuthorizationError, VisualPayloadTooLargeError) as error:
                raise _Refused(Failed(run_id, "incompatible", str(error), unsent=True)) from error
        else:
            prompt_blocks = [{"type": "text", "text": prompt}]
        if failure := await turn.account_failure():
            raise _Refused(failure)
        if active.cancel.is_set():
            yield Failed(run_id, "cancelled", "The answer was stopped.")
            return
        watcher = asyncio.create_task(self._stop_after_cancel(active))
        try:
            request = asyncio.create_task(connection.request(
                "session/prompt", {"sessionId": session_id, "prompt": prompt_blocks}))
            outside = False
            granted = frozenset(tool.name for tool in turn.tools or ())
            async for event in self._updates(run_id, session_id, connection, request, granted):
                if event is None:  # a tool outside SKAZ's: stop at once, never wait for its result
                    outside = True
                    active.cancel.set()
                    with contextlib.suppress(AcpClosed, ConnectionError):
                        await connection.notify("session/cancel", {"sessionId": session_id})
                    break
                yield event
            if outside:
                # Writing the notification to stdin does not mean OpenCode has read it.
                # Allow its cancelled prompt reply before _acp terminates the process.
                # No more updates are consumed and a silent child cannot hold up shutdown.
                try:
                    await asyncio.wait({request}, timeout=min(1.0, self._grace))
                finally:
                    request.cancel()
                    await asyncio.gather(request, return_exceptions=True)
                # ACP can emit an unsolicited call even with a verified policy and no advertised
                # tools. The model already received the request. Never resend it automatically.
                yield Failed(run_id, "other", TOOL_BLOCKED, retry_blocked=True)
                return
            try:
                reply = request.result()
            except AcpError as error:
                if active.cancel.is_set():
                    yield Failed(run_id, "cancelled", "The answer was stopped.")
                    return
                kind, message = classify_error(error.details(), error.code)
                yield Failed(run_id, kind, message)
                return
            except AcpClosed:
                yield (Failed(run_id, "cancelled", "The answer was stopped.") if active.cancel.is_set()
                       else Failed(run_id, "other", "OpenCode stopped unexpectedly."))
                return
            stop = reply.get("stopReason")
            if stop == "cancelled" or active.cancel.is_set():
                yield Failed(run_id, "cancelled", "The answer was stopped.")
            elif stop == "refusal":
                yield Failed(run_id, "other", "The OpenCode model declined to answer this request.")
            elif stop == "max_tokens":
                yield Failed(run_id, "other", "The answer reached the model's output limit before it ended.")
            else:
                raw_usage = reply.get("usage")
                usage: dict[str, Any] = raw_usage if isinstance(raw_usage, dict) else {}
                yield Completed(run_id, opencode_usage(usage))
        finally:
            watcher.cancel()
            await asyncio.gather(watcher, return_exceptions=True)

    async def _resume(self, run_id: str, session_id: str, servers: list[dict[str, Any]], work: Path,
                      connection: AcpConnection) -> dict[str, Any]:
        """``session/resume`` of a chat's live session with this answer's SKAZ MCP server (``session/load``
        where resume is unknown; the history it replays before its reply is discarded). A refusal is
        ``session_lost`` — nothing was sent."""
        lost = Failed(run_id, "other", SESSION_LOST, unsent=True, session_lost=True)
        params = {"sessionId": session_id, "cwd": str(work), "mcpServers": servers}
        try:
            try:
                session = await connection.request("session/resume", params, timeout=self._start_timeout)
            except AcpError as error:
                if error.code != METHOD_NOT_FOUND:
                    raise
                session = await connection.request("session/load", params, timeout=self._start_timeout)
                connection.discard_notifications()
        except AcpError as error:
            raise _Refused(lost) from error
        except (AcpClosed, TimeoutError) as error:
            stopped = Failed(run_id, "other", "OpenCode stopped while starting.", unsent=True)
            raise _Refused(stopped) from error
        if not isinstance(session.get("configOptions"), list):
            raise _Refused(lost)
        return session

    async def _select(self, turn: AgentTurn, options: object, credentials: Sequence[str], session_id: str,
                      connection: AcpConnection) -> None:
        """The model and reasoning the user chose — exactly, or the run is refused (no fallback)."""
        run_id = turn.run_id
        model_option = _config_option(options, "model")
        current = model_option.get("currentValue") if model_option is not None else None
        wanted = turn.model or (current if isinstance(current, str) else None)
        if not wanted or not provider_allowed(wanted, credentials):
            message = CHOOSE_MODEL if not turn.model else MODEL_UNAVAILABLE
            raise _Refused(Failed(run_id, "incompatible", message))
        if wanted not in _values(model_option):
            raise _Refused(Failed(run_id, "incompatible", MODEL_UNAVAILABLE))
        if self._refuse_route is not None:
            reason = await disk_call(self._refuse_route, wanted)
            if reason is not None:
                raise _Refused(Failed(run_id, "other", reason, unsent=True, permanent=True))
        if not turn.model and self._native_account is not None:
            reason = await self._native_account(wanted)
            if reason is not None:
                raise _Refused(Failed(run_id, "auth", reason, unsent=True, permanent=True))
        if wanted != current:
            options = await self._set(connection, session_id, "model", wanted, run_id, wanted)
        if not turn.effort:
            return
        effort = _config_option(options, "effort")
        if turn.effort not in _values(effort):
            raise _Refused(Failed(run_id, "incompatible", EFFORT_UNAVAILABLE))
        if effort is not None and effort.get("currentValue") != turn.effort:
            await self._set(connection, session_id, "effort", turn.effort, run_id, wanted)

    async def _set(self, connection: AcpConnection, session_id: str, config_id: str, value: str, run_id: str,
                   model: str) -> object:
        message = MODEL_UNAVAILABLE if config_id == "model" else EFFORT_UNAVAILABLE
        try:
            reply = await connection.request("session/set_config_option",
                                             {"sessionId": session_id, "configId": config_id, "value": value},
                                             timeout=self._start_timeout)
        except (AcpError, AcpClosed, TimeoutError) as error:
            raise _Refused(Failed(run_id, "incompatible", message)) from error
        # Even a successful reply can leave the previous model (and its provider) selected.
        options = reply.get("configOptions")
        selected = _config_option(options, "model")
        if selected is None or selected.get("currentValue") != model:
            raise _Refused(Failed(run_id, "incompatible", MODEL_UNAVAILABLE, unsent=True, permanent=True))
        if config_id == "effort":
            effort = _config_option(options, "effort")
            if effort is None or effort.get("currentValue") != value:
                raise _Refused(Failed(run_id, "incompatible", message, unsent=True, permanent=True))
        return options

    async def _updates(self, run_id: str, session_id: str, connection: AcpConnection,
                       request: asyncio.Task[dict[str, Any]],
                       granted: frozenset[str]) -> AsyncIterator[AgentEvent | None]:
        """None signals a call outside this turn's MCP grant, including every call on a Study job."""
        names: dict[str, str] = {}
        announced: set[str] = set()
        async for method, params in _until(connection, request):
            if method != "session/update" or params.get("sessionId") not in (None, session_id):
                continue
            update = params.get("update") or {}
            kind = update.get("sessionUpdate")
            if kind == "agent_message_chunk":
                text = _chunk_text(update)
                if text:
                    yield TextDelta(run_id, text)
                continue
            if kind not in ("tool_call", "tool_call_update"):
                continue
            call_id = str(update.get("toolCallId") or "")
            if call_id not in names or update.get("name"):
                raw_name = str(update.get("name") or update.get("title") or "")
                name = _granted_tool(raw_name, granted)
                if not call_id or name is None or (call_id in names and names[call_id] != name):
                    refused("opencode", "tool")
                    yield None
                    return
                names[call_id] = name
            raw = update.get("rawInput")
            status = update.get("status")
            finished = kind == "tool_call_update" and status in ("completed", "failed")
            # OpenCode announces a tool while its input still streams (``pending``, ``{}``); the
            # arguments arrive with ``in_progress``. SKAZ shows the call once, with them.
            if call_id not in announced and (finished or (isinstance(raw, dict) and raw)):
                announced.add(call_id)
                yield ToolCall(run_id, call_id, names[call_id], raw if isinstance(raw, dict) else {})
            if finished:
                yield ToolResult(run_id, call_id, _tool_output(update), status == "failed")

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
    """Keep the last stderr lines for diagnosis only; never logged or shown."""
    while True:
        line = await stream.readline()
        if not line:
            return
        tail.append(line.decode(errors="replace").strip())
