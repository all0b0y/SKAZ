"""Routing of approved web calls in chat and the foreground BB MCP registry."""
from __future__ import annotations

from dataclasses import replace
from unittest.mock import Mock

import httpx
import pytest

from skaz.browser_bridge import BrowserBridge
from skaz.config import AppConfig
from skaz.knowledge.agents.engine import EngineId
from skaz.knowledge.agents.web import NO_SEARCHER
from skaz.knowledge.api.agents import _web_search
from skaz.knowledge.chats.model import MessageInput
from skaz.knowledge.mcp.bb_setup_mode import SetupReadArgs
from skaz.knowledge.permissions.browser_tools import BROWSER_GUIDE, BrowserReadArgs, BrowserSearchArgs
from skaz.knowledge.permissions.web_read import WEB_READ_TOOL, WebReadArgs
from skaz.knowledge.permissions.web_tool import WEB_TOOL, WebSearchArgs
from skaz.runtime import Runtime

from .chat_support import Agents, finished, install


@pytest.mark.parametrize("port", [12345, None], ids=["desktop", "unavailable-bridge"])
async def test_desktop_registers_only_browser_tools(
    kb_config: AppConfig, monkeypatch: pytest.MonkeyPatch, port: int | None,
) -> None:
    # Even if desktop startup failed, never pass the user's query to a search provider.
    bridge = BrowserBridge(port, b"test" * 8)
    async with httpx.AsyncClient() as client:
        runtime = Runtime(replace(kb_config, browser_bridge=bridge), http_client=client)
        closed = []
        try:
            assert runtime.kb_web_search is None
            assert runtime.kb_agents.desktop_browser is (port is not None)
            for engine in ("hermes", "opencode", "codex", "claude_code"):
                support = _web_search(runtime.kb_agents, engine)
                assert support.available is (port is not None)
                assert support.through is None
                assert bool(support.reason) is (port is None)

            chat, bb = runtime.kb_browser, runtime.kb_bb_browser
            assert chat is not None and bb is not None and chat is not bb
            assert chat.policy.runs == runtime.kb_chats.run_ref and chat.policy.approval_timeout_s is None
            assert bb.policy.runs == runtime.kb_bb_mcp.product_ref and bb.policy.approval_timeout_s == 150
            assert chat.reader is not bb.reader
            for browser, registry in ((chat, runtime.kb_tools), (bb, runtime.kb_bb_mcp.server.registry)):
                assert browser.bridge is bridge
                assert browser.policy.broker is runtime.kb_web
                assert browser.policy.rules is runtime.kb_search_rules
                search, read = registry.get(WEB_TOOL), registry.get(WEB_READ_TOOL)
                assert search and search.args is BrowserSearchArgs and search.run == browser.search
                assert read and read.args is BrowserReadArgs
                # In BB chats the reader first asks the setup mode, which opens pages itself.
                assert (read.run == browser.read) is (browser is chat)
                for resource in (browser, browser.reader):
                    close = Mock(wraps=resource.close)
                    monkeypatch.setattr(resource, "close", close)
                    closed.append(close)
        finally:
            runtime.close()
        runtime.close()
        for close in closed:
            close.assert_called_once_with()


async def test_standalone_requires_a_connected_search_provider(kb_config: AppConfig) -> None:
    async with httpx.AsyncClient() as client:
        runtime = Runtime(kb_config, http_client=client)
        try:
            assert runtime.kb_web_search is not None
            assert runtime.kb_browser is None and runtime.kb_bb_browser is None
            assert runtime.kb_agents.desktop_browser is None
            support = _web_search(runtime.kb_agents, "hermes")
            assert not support.available and support.reason == NO_SEARCHER
            for registry in (runtime.kb_tools, runtime.kb_bb_mcp.server.registry):
                search, read = registry.get(WEB_TOOL), registry.get(WEB_READ_TOOL)
                assert search and search.args is WebSearchArgs
                # In BB chats the setup mode adds find and follow to the usual fields.
                expected = WebReadArgs if registry is runtime.kb_tools else SetupReadArgs
                assert read and read.args is expected and issubclass(expected, WebReadArgs)
        finally:
            runtime.close()


@pytest.mark.parametrize("engine", ["hermes", "claude_code"])
async def test_desktop_chat_offers_browser_tools_and_disables_native_search(
    kb_config: AppConfig, engine: EngineId,
) -> None:
    config = replace(kb_config, browser_bridge=BrowserBridge(12345, b"test" * 8))
    async with httpx.AsyncClient() as client:
        runtime = Runtime(config, http_client=client)
        try:
            agents = Agents()
            install(runtime, agents)
            runtime.kb.connect(None)
            view = await runtime.kb_chats.create(engine=engine, title="Browser tools")
            await runtime.kb_chats.send(view.chat.id, MessageInput(text="Привет"))
            await finished(runtime.kb_chats)
            (turn,) = agents.engines[engine].turns
            specs = {tool.name: tool.input_schema for tool in turn.tools or ()}
            assert "site" in specs[WEB_TOOL]["properties"]
            assert "follow" in specs[WEB_READ_TOOL]["properties"]
            assert BROWSER_GUIDE in turn.instructions
            assert turn.web is None
        finally:
            await runtime.kb_chats.close()
            runtime.close()
