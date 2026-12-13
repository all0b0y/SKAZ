"""Optional real-web arm of the public freshness experiment.

Each case has a single fixed public search, unrelated to the contents of the user's
chat or library. Only the decision to request it, page selection and answer are tested.
Search results are cached per case. Search and reader share no state with user chats.
"""

from __future__ import annotations

import asyncio
import os
import shutil
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory

from sol import DISABLED, Sol

from skaz.knowledge.agents.tools import ToolInputError
from skaz.knowledge.agents.web_runner import CodexSearch, SearchOutcome
from skaz.knowledge.ids import new_id, utc_now
from skaz.knowledge.permissions.search_rules import ActiveRules, ChatRules, WebRules, screen
from skaz.knowledge.permissions.store import RunRef
from skaz.knowledge.permissions.web_read import WebPageReader
from skaz.knowledge.permissions.web_search import WebSearchRecord
from skaz.knowledge.permissions.web_tool import web_search_tool

PUBLIC = {
    "euro": ("site:ecb.europa.eu current number of euro area member countries", "ecb.europa.eu"),
    "nato": ("site:nato.int NATO member countries how many allies today", "nato.int"),
    "python": ("site:python.org downloads latest stable Python release", "python.org"),
    "saturn": ("site:science.nasa.gov Saturn moons latest confirmed number 2026", "nasa.gov"),
}


class _SearchRpc(Sol):
    """CodexSearch transport using the benchmark's cross-platform CLI lifecycle."""

    async def __aenter__(self):
        binary = shutil.which("codex.exe" if os.name == "nt" else "codex")
        if not binary:
            raise FileNotFoundError("Codex CLI unavailable")
        flags = (
            'forced_login_method="chatgpt"', 'web_search="live"', "mcp_servers={}",
            *(f"features.{key}=false" for key in DISABLED),
        )
        keys = {
            "HOME", "USERPROFILE", "CODEX_HOME", "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "TMP",
            "TEMP", "TMPDIR", "LANG", "APPDATA", "LOCALAPPDATA", "COMSPEC", "HTTPS_PROXY", "HTTP_PROXY",
            "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR",
        }
        self.proc = await asyncio.create_subprocess_exec(
            binary, "--no-daemon", "app-server", "--stdio",
            *(v for flag in flags for v in ("-c", flag)), cwd=self.cwd,
            env={k: v for k, v in os.environ.items() if k.upper() in keys},
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, limit=self.limit,
        )
        try:
            await self._rpc("initialize", {
                "clientInfo": {"name": "skaz", "version": "0.1.0"},
                "capabilities": {"experimentalApi": True},
            })
            await self._send({"method": "initialized", "params": {}})
            if max((await self.check())["usedPercent"].values(), default=0) >= 98:
                raise RuntimeError("Insufficient Codex quota")
        except BaseException:
            await self._close()
            raise
        return self

    async def request(self, method, params):
        if method == "thread/start":
            params = {**params, "model": self.model, "serviceTier": None,
                      "config": {**params["config"], "mcp_servers": {}}}
            result = await self._rpc(method, params)
            if result.get("model", self.model) != self.model:
                raise RuntimeError("Unexpected search model")
            self.thread = result["thread"]["id"]
            return result
        if method == "turn/start":
            return await self._rpc(method, {**params, "model": self.model, "effort": "low"})
        raise RuntimeError("Unexpected RPC method")

    async def next_event(self):
        while True:
            event = await self._read()
            if "id" in event:
                await self._deny(event)
                continue
            data = event.get("params") or {}
            if data.get("threadId") == self.thread:
                if event.get("method") == "thread/tokenUsage/updated":
                    self.usage.update(data["tokenUsage"]["total"])
                if event.get("method") == "item/completed" and data["item"]["type"] == "webSearch":
                    self.searched = True
            return event


class _Live:
    """A short-lived search runner, approval record and site rules for one public fixture."""

    def __init__(self, case_id, temp):
        self.query, self.site = PUBLIC[case_id]
        self.rules = ActiveRules(only=(self.site,))
        self.directory = TemporaryDirectory(dir=temp)
        self.cwd = Path(self.directory.name).resolve()
        self.reader = WebPageReader(self, self, self.run, cache_dir=self.cwd / "web-cache")
        self.active = True
        self.records = {}
        self.lock = asyncio.Lock()
        self.outcome = None
        self.search_usage = []

    def run(self, run_id):
        return RunRef(run_id, run_id, run_id, "codex") if self.active else None

    async def choose(self, engine):
        return "codex"

    async def request(self, ref, query):
        now = utc_now()
        record = WebSearchRecord(
            id=new_id("search"), chat_id=ref.chat_id, message_id=ref.message_id, run_id=ref.run_id,
            engine="codex", query=self.query, allowed_domains=(self.site,), blocked_domains=(),
            status="allowed", auto=True, reason=None, links=(), created_at=now, decided_at=now,
            searcher="codex", rules=self.rules,
        )
        self.records[record.id] = record
        return record

    async def started(self, search_id):
        return self.get(search_id)

    async def record_links(self, search_id, links, *, is_error):
        record = self.get(search_id)
        if record is not None:
            self.records[search_id] = replace(
                record, links=screen(links, self.rules).kept, execution="error" if is_error else "done",
            )
        return self.get(search_id)

    def get(self, search_id):
        return self.records.get(search_id) if self.active else None

    def approved_result(self, chat_id, url):
        return next((r for r in tuple(self.records.values()) if r.chat_id == chat_id and r.execution == "done"
                     and any(link.url == url for link in r.links)), None)

    def global_rules(self):
        return WebRules(only_on=True, only=(self.site,))

    def beta(self):
        return True

    def chat(self, chat_id):
        return ChatRules()

    def rpc(self, *, max_message_bytes, web_search):
        if web_search != "live" or not self.active:
            raise ValueError("Search closed")
        self.client = _SearchRpc(self.cwd)
        self.client.limit = max_message_bytes
        self.client.usage = {}
        self.client.searched = False
        self.search_usage.append(self.client.usage)
        return self.client

    async def search(self, engine, query):
        if not self.active or engine != "codex" or query != self.query:
            raise ToolInputError("Only the designated public query is available.")
        async with self.lock:
            if self.outcome is None:
                self.outcome = await CodexSearch(self).search(None, self.query)
                if not self.outcome.error and not self.client.searched:
                    self.outcome = SearchOutcome(error="Codex did not report a live web search.")
            return self.outcome

    def __call__(self):
        self.active = False
        self.records.clear()
        self.reader.close()
        self.directory.cleanup()


def bind_live(registry, case_id: str, temp: Path):
    """Register only on a disposable registry. Call the returned object in finally."""
    live = _Live(case_id, temp)
    try:
        tool = web_search_tool(live, live.run, live)
        hint = " This test sends only one fixed public topic query. Repeats use the same results."
        registry.add((replace(tool, description=tool.description + hint), live.reader.tool()))
    except BaseException:
        live()
        raise
    return live
