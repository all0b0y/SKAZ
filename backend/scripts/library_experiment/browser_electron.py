"""Run the packaged Electron engine and SKAZ driver in a private, windowless test process."""

from __future__ import annotations

import asyncio
import os
import subprocess
from contextlib import suppress
from functools import cache
from pathlib import Path
from tempfile import TemporaryDirectory

from skaz.browser_bridge import BrowserBridge

ROOT = Path(__file__).resolve().parents[3]

# The only standalone harness code is startup and shutdown. The browser policy, DOM projection
# and private authenticated transport are exactly the production implementations.
_ENTRY = r"""
import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { startBrowserBridge } from './electron/browserBridge'
import { createBrowserDriver } from './electron/browserDriver'

const home = path.join(__dirname, 'profile')
app.setPath('userData', home)
app.setPath('sessionData', home)
app.setPath('crashDumps', home)
app.setAppLogsPath(home)
app.on('window-all-closed', () => {})
app.on('browser-window-created', () => app.exit(4))
const alive = path.join(__dirname, 'active')
let bridge
app.whenReady().then(async () => {
  bridge = await startBrowserBridge(createBrowserDriver())
  const ready = path.join(__dirname, 'ready')
  fs.writeFileSync(ready+'.tmp', bridge.env.SKAZ_BROWSER_BRIDGE, {mode: 0o600, flag: 'wx'})
  fs.renameSync(ready+'.tmp', ready)
}).catch(() => app.exit(3))
setInterval(() => {
  let running = fs.existsSync(alive)
  try { process.kill(Number(process.env.SKAZ_BENCH_PARENT), 0) } catch { running = false }
  if (!running) {
    bridge?.close()
    app.exit(0)
  }
}, 100)
"""

_BUILD = """
require('esbuild').buildSync({
  stdin: { contents: require('node:fs').readFileSync(0, 'utf8'), loader: 'ts', resolveDir: process.cwd() },
  platform: 'node', bundle: true, external: ['electron'], format: 'cjs', loader: { '.js': 'text' }
})
"""


@cache
def _bundle() -> bytes:
    return subprocess.run(
        ["node", "-e", _BUILD], cwd=ROOT, input=_ENTRY.encode(), stdout=subprocess.PIPE,
        check=True, timeout=30, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ).stdout


def prepare_chromium(root: Path) -> None:
    """Prepare once before running the clock. The bundle stays in this process only."""
    root.mkdir(parents=True, exist_ok=True)
    _bundle()


class Chromium:
    def __init__(self, executable: Path, temp: Path):
        self.executable = Path(executable).resolve(strict=True)
        self.temp = Path(temp).resolve()
        self.bundle = _bundle()
        self._process = self._bridge = self._directory = None
        self.pid = None

    async def __aenter__(self):
        self.temp.mkdir(parents=True, exist_ok=True)
        self._directory = TemporaryDirectory(dir=self.temp)
        folder = Path(self._directory.name)
        self._active = folder / "active"
        ready = folder / "ready"
        try:
            (folder / "profile").mkdir(mode=0o700)
            self._active.touch()
            entry = folder / "probe.cjs"
            entry.write_bytes(self.bundle)
            env = {k: v for k, v in os.environ.items() if k.upper() in {
                "PATH", "SYSTEMROOT", "COMSPEC", "WINDIR", "LANG", "APPDATA", "LOCALAPPDATA",
            }}
            env.update(TEMP=str(folder), TMP=str(folder), HOME=str(folder),
                       USERPROFILE=str(folder), SKAZ_BENCH_PARENT=str(os.getpid()))
            self._process = await asyncio.create_subprocess_exec(
                str(self.executable), str(entry), cwd=folder, env=env,
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            self.pid = self._process.pid
            async with asyncio.timeout(12):
                while not ready.is_file():
                    if self._process.returncode is not None:
                        raise RuntimeError("Electron exited before opening its private channel.")
                    await asyncio.sleep(0.01)
            port, key = ready.read_text(encoding="ascii").split(":")
            ready.unlink()
            self._bridge = BrowserBridge(int(port), bytes.fromhex(key))
            return self
        except BaseException:
            await self.__aexit__(None, None, None)
            raise

    async def request(self, payload):
        if self._bridge is None:
            raise RuntimeError("Electron is not running.")
        return await self._bridge.request(payload)

    async def __aexit__(self, *_):
        self._bridge = None
        self._active.unlink(missing_ok=True)
        if self._process and self._process.returncode is None:
            try:
                await asyncio.wait_for(self._process.wait(), 3)
            except TimeoutError:
                with suppress(ProcessLookupError):
                    self._process.kill()
                await self._process.wait()
        if self._directory:
            self._directory.cleanup()
