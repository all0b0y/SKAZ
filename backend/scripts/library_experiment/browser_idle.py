"""Single-process browser memory control on Windows. No model or provider calls."""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import quote_plus, urlsplit

import psutil
from browser_electron import Chromium, prepare_chromium
from browser_obscura import Obscura
from browser_run import CASES, Monitor

from skaz.knowledge.ids import utc_now
from skaz.knowledge.permissions.browser_tools import SITES
from skaz.knowledge.permissions.browser_tunnel import BrowserTunnel

OUTPUT = Path(__file__).resolve().parents[3] / "docs/library-search-product/browser-idle.json"
INDICES = (1, 3, 11)
IDLE_SECONDS = 2


def idle(pid: int) -> dict[str, float]:
    parent = psutil.Process(pid)
    infos = [parent.memory_info()]
    for child in parent.children(recursive=True):
        try:
            infos.append(child.memory_info())
        except psutil.NoSuchProcess:
            continue
    return {name: round(sum(getattr(i, name) for i in infos) / 2**20, 2) for name in ("rss", "private")}


async def visit(engine, action: str, url: str) -> str:
    host = urlsplit(url).hostname
    assert host
    try:
        async with asyncio.timeout(32), BrowserTunnel(host) as tunnel:
            page = await engine.request({"action": action, "url": url, "proxyPort": tunnel.port})
        return "nonempty" if page.get("links" if action == "search" else "text") else "empty"
    except Exception as exc:
        return type(exc).__name__


async def measure(engine) -> dict:
    async with engine:
        await asyncio.sleep(IDLE_SECONDS)
        before = idle(engine.pid)
        requests = []
        monitor = Monitor(engine)
        monitor.worker.start()
        try:
            for index in INDICES:
                site, query, _, reference = CASES[index - 1]
                search = SITES[site].format(quote_plus(query))
                requests.append({"case": index, "search": await visit(engine, "search", search),
                                 "read": await visit(engine, "read", reference)})
        finally:
            samples = monitor.finish()
        await asyncio.sleep(IDLE_SECONDS)
        after = idle(engine.pid)
        if not samples["samples"]:
            raise RuntimeError("The process tree could not be sampled.")
        peak = {name: samples[f"peak_{name}_mib"] for name in before}
        return {
            "idle_before": before, "peak": peak, "idle_after": after,
            "peak_minus_before": {k: round(peak[k] - before[k], 2) for k in before},
            "after_minus_before": {k: round(after[k] - before[k], 2) for k in before},
            "samples": samples["samples"], "requests": requests,
        }


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--out", type=Path, default=OUTPUT)
    args = parser.parse_args()
    root = args.root.resolve()
    if sys.platform != "win32":
        parser.error("This control uses psutil Windows private bytes.")
    prepare_chromium(root)
    results = {
        "utc": utc_now(), "cases": INDICES, "idle_seconds": IDLE_SECONDS, "model_calls": 0,
        "method": "One launch per engine. Process tree sums in MiB. Peak sampled every ~40 ms during "
                  "the six requests. RSS can count shared pages more than once. Windows private bytes "
                  "measure private commit. Baseline uses windowless Electron without the SKAZ UI.",
        "status": "Nonempty means links for search or text for read, without a relevance check.",
    }
    for name, cls, exe in (("chromium", Chromium, "electron/electron.exe"),
                           ("obscura", Obscura, "obscura/v0.2.9/obscura.exe")):
        with TemporaryDirectory(dir=root, ignore_cleanup_errors=True) as folder:
            results[name] = await measure(cls(root / exe, Path(folder)))
            print(name, results[name], flush=True)
    args.out.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    asyncio.run(main())
