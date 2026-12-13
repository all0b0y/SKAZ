"""Isolated Obscura CDP adapter for the public search benchmark only.

No profile, file access, private network opt-in, arbitrary host or JavaScript tool.
The browser emits the same SKAZ snapshot as Electron. Obscura's Fetch interception
covers main documents; the local TLS tunnel also restricts subresource destinations.
"""

from __future__ import annotations

import asyncio
import json
import os
import secrets
import subprocess
import time
from contextlib import suppress
from pathlib import Path
from urllib.parse import urlsplit

from websockets.asyncio.client import connect

from skaz.knowledge.permissions.browser_tunnel import BrowserTunnel

SNAPSHOT = Path(__file__).resolve().parents[3] / "electron" / "browserSnapshot.js"
HOSTS = frozenset({
    "docs.python.org", "en.wikipedia.org", "ru.wikipedia.org", "arxiv.org",
    "pubmed.ncbi.nlm.nih.gov", "duckduckgo.com", "www.rfc-editor.org",
    "docs.djangoproject.com", "developer.mozilla.org",
})


def _validate(url: str) -> None:
    parsed = urlsplit(url)
    if (parsed.scheme != "https" or parsed.netloc.lower().removesuffix(":443") not in HOSTS
            or len(url.encode("utf-8", "replace")) > 4096 or not url.isprintable()
            or any(c.isspace() or c == "\\" for c in url)):
        raise ValueError("URL outside the public benchmark.")


async def _pipe(reader, writer):
    while data := await reader.read(65536):
        writer.write(data)
        await writer.drain()


class Obscura:
    """One browser process per question, a fresh browsing context for each command."""

    def __init__(self, executable: Path, temp: Path):
        self.executable = Path(executable).resolve(strict=True)
        self.temp = Path(temp).resolve()
        self._tasks = set()
        self._process = self._socket = self._server = None
        self._counter = 0
        self._lock = asyncio.Lock()
        self._route = None
        self.pid = None

    async def _tunnel(self, reader, writer):
        # Obscura 0.2.9 takes its proxy at launch. Forward only to the currently bound
        # single-origin BrowserTunnel, which validates CONNECT and pins public DNS.
        route = self._route
        task = asyncio.current_task()
        self._tasks.add(task)
        upstream = None
        pipes = []
        try:
            async with asyncio.timeout(30):
                header = await reader.readuntil(b"\r\n\r\n")
                method, target, _ = header.split(b"\r\n", 1)[0].decode("ascii").split()
                host = target.lower().removesuffix(":443")
                if (method != "CONNECT" or not target.endswith(":443") or host not in HOSTS
                        or not route or self._route is not route or route[0] != host):
                    writer.write(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
                    await writer.drain()
                    return
                remote, upstream = await asyncio.open_connection("127.0.0.1", route[1])
                upstream.write(header)
                await upstream.drain()
                pipes = [asyncio.create_task(_pipe(reader, upstream)),
                         asyncio.create_task(_pipe(remote, writer))]
                await asyncio.wait(pipes, return_when=asyncio.FIRST_COMPLETED)
        except (OSError, ValueError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
            pass
        finally:
            self._tasks.discard(task)
            writer.close()
            if upstream:
                upstream.close()
            for p in pipes:
                p.cancel()
            await asyncio.gather(*pipes, return_exceptions=True)

    async def __aenter__(self):
        self.temp.mkdir(parents=True, exist_ok=True)
        self._source = SNAPSHOT.read_text("utf-8")
        self._server = await asyncio.start_server(self._tunnel, "127.0.0.1", 0, limit=16384)
        port = self._server.sockets[0].getsockname()[1]
        ready = self.temp / ("bound-" + secrets.token_hex(8) + ".json")
        token = secrets.token_hex(32)
        env = {k: v for k, v in os.environ.items()
               if k.upper() in {"PATH", "WINDIR", "SYSTEMROOT", "COMSPEC", "LANG"}}
        env.update(TEMP=str(self.temp), TMP=str(self.temp), HOME=str(self.temp),
                   USERPROFILE=str(self.temp), OBSCURA_CDP_TOKEN=token)
        try:
            self._process = await asyncio.create_subprocess_exec(
                str(self.executable), "serve", "--host", "127.0.0.1", "--port", "0",
                "--ready-file", str(ready), "--proxy", f"http://127.0.0.1:{port}", "--quiet",
                cwd=self.temp, env=env, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            self.pid = self._process.pid
            async with asyncio.timeout(10):
                while not ready.exists():
                    if self._process.returncode is not None:
                        raise RuntimeError("Obscura exited before the CDP endpoint was ready.")
                    await asyncio.sleep(0.01)
                address = json.loads(ready.read_bytes())
                if address["pid"] != self.pid or address["host"] != "127.0.0.1":
                    raise RuntimeError("Unexpected CDP address.")
                self._socket = await connect(
                    f"ws://127.0.0.1:{int(address['port'])}/devtools/browser",
                    additional_headers={"Authorization": "Bearer " + token}, proxy=None,
                    ping_interval=None, close_timeout=0.5, max_size=8 * 1024 * 1024,
                )
                await self._call("Browser.getVersion")
            return self
        except BaseException:
            await self.__aexit__(None, None, None)
            raise

    async def __aexit__(self, *_):
        if self._server:
            self._server.close()
        if self._socket:
            with suppress(Exception):
                await self._socket.close()
        if self._process:
            if self._process.returncode is None:
                with suppress(ProcessLookupError):
                    self._process.terminate()
            await self._process.wait()
        tasks = list(self._tasks)
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if self._server:
            with suppress(TimeoutError):
                await asyncio.wait_for(self._server.wait_closed(), 1)

    async def _call(self, method, params=None, session_id=None):
        self._counter += 1
        call = {"id": self._counter, "method": method, "params": params or {}}
        if session_id is not None:
            call["sessionId"] = session_id
        await self._socket.send(json.dumps(call))
        while True:
            event = json.loads(await self._socket.recv())
            if event.get("id") == self._counter:
                if "error" in event:
                    raise RuntimeError(f"Obscura {method}: {str(event['error'])[:200]}")
                return event["result"]

    async def request(self, payload: dict) -> dict:
        url = payload["url"]
        _validate(url)
        if payload.get("action") not in {"search", "read"}:
            raise ValueError("Unsupported adapter command")
        async with self._lock, asyncio.timeout(28):
            host = urlsplit(url).hostname
            port = payload.get("proxyPort")
            if port is not None:
                if not isinstance(port, int) or not 1024 <= port <= 65535:
                    raise ValueError("Unexpected browser proxy port")
                return await self._navigate(url, host, port)
            async with BrowserTunnel(host) as tunnel:
                return await self._navigate(url, host, tunnel.port)

    async def _navigate(self, url, host, port):
        self._route = (host, port)
        try:
            ctx = (await self._call("Target.createBrowserContext"))["browserContextId"]
            try:
                options = {"browserContextId": ctx, "url": "about:blank"}
                page = await self._call("Target.createTarget", options)
                session = await self._call("Target.attachToTarget",
                                           {"targetId": page["targetId"], "flatten": True})
                sid = session["sessionId"]
                await self._call("Page.enable", {}, sid)
                nav = await self._call("Page.navigate", {"url": url}, sid)
                if nav.get("errorText"):
                    raise RuntimeError("Obscura navigation: " + nav["errorText"][:180])
                end = time.monotonic() + 10
                while True:
                    raw = await self._call("Runtime.evaluate", {
                        "expression": self._source, "returnByValue": True, "awaitPromise": True,
                    }, sid)
                    snap = raw.get("result", {}).get("value")
                    if isinstance(snap, dict) and snap.get("url") != "about:blank":
                        _validate(snap["url"])
                        if urlsplit(snap["url"]).hostname != host:
                            raise ValueError("Blocked cross-site result")
                        if not snap.get("pending") or time.monotonic() >= end:
                            # Mirror the UTF-8 response cap in electron/browserDriver.ts.
                            while snap["text"] and len(json.dumps(
                                snap, ensure_ascii=False, separators=(",", ":")
                            ).encode()) > 120 * 1024:
                                snap["text"] = snap["text"][:len(snap["text"]) // 2]
                                snap["truncated"] = True
                            return snap
                    elif raw.get("exceptionDetails") or time.monotonic() >= end:
                        raise RuntimeError("Obscura could not take the public page snapshot.")
                    await asyncio.sleep(0.25)
            finally:
                with suppress(Exception):
                    await asyncio.wait_for(self._call("Target.disposeBrowserContext",
                                                      {"browserContextId": ctx}), 1.5)
        finally:
            self._route = None
