"""Read-only process accounting for a single Electron process tree.

One JSON request per line. Only numeric totals cross back to the driver. Never
log a process name, command, environment, session, library path or exception.
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

if __package__:
    from .darwin_usage import Usage, process_usage
else:
    # Isolated mode (-I) omits this script's own directory.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from darwin_usage import Usage, process_usage

try:
    import psutil
except ImportError:
    psutil = None

AGENT = re.compile(
    r"(?:^|[/\\\s])(?:codex(?:-app-server)?|claude(?:-code)?|hermes(?:-agent|-acp)?|"
    r"opencode(?:-cli)?|llama-server)(?:\.(?:cmd|exe|js|mjs|py))?(?:\s|$)", re.I)
BACKEND = re.compile(r"(?:^|[/\\\s])skaz-backend(?:\.exe)?(?:\s|$)|(?:^|\s)-m\s+skaz\s+--port(?:\s|=)")
BB = re.compile(r"(?:^|[/\\\s])bb-app\.js(?:\s|$)")
GROUPS = ("window", "main", "backend", "workers", "bb", "agents", "total")


@dataclass(frozen=True)
class Process:
    parent: int
    birth: str
    seconds: float
    mb: float
    launch: str


def from_psutil(root: int) -> dict[int, Process]:
    parent = psutil.Process(root)
    result = {}
    for process in [parent, *parent.children(recursive=True)]:
        try:
            with process.oneshot():
                cpu = process.cpu_times()
                name = process.name()
                try:
                    launch = " ".join(process.cmdline()[:9])
                except psutil.AccessDenied:
                    launch = name
                result[process.pid] = Process(
                    process.ppid(), str(process.create_time()), cpu.user + cpu.system,
                    process.memory_info().rss / 1048576, launch[:800])
        except psutil.NoSuchProcess:
            continue
    return result


def ps(*args: str) -> list[str]:
    # The first pass asks only for the parent links. Ask for details solely
    # for the selected descendants. No shell is involved.
    call = subprocess.run(
        ["/bin/ps", *args], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        text=True, encoding="utf-8", errors="replace", timeout=3, env={"LC_ALL": "C"})
    if call.returncode:
        raise RuntimeError("Unable to read process accounting")
    return call.stdout.splitlines()


def seconds(value: str) -> float:
    # Darwin TIME is cumulative user + system CPU in [[d-]h:]mm:ss.xx.
    days, _, clock = value.rpartition("-")
    result = 0.0
    for part in clock.split(":"):
        result = result * 60 + float(part)
    return int(days or 0) * 86400 + result


def from_darwin(root: int) -> dict[int, Process]:
    children: dict[int, list[int]] = {}
    for line in ps("-ax", "-o", "pid=", "-o", "ppid="):
        pid, parent = map(int, line.split())
        children.setdefault(parent, []).append(pid)
    target = {root}
    todo = [root]
    while todo:
        for pid in children.get(todo.pop(), ()):
            if pid not in target:
                target.add(pid)
                todo.append(pid)
    result = {}
    for line in ps("-ww", "-p", ",".join(map(str, sorted(target))),
                   "-o", "pid=", "-o", "ppid=", "-o", "rss=", "-o", "time=",
                   "-o", "lstart=", "-o", "args="):
        # C locale lstart contains five fields (weekday, month, day, time, year).
        values = line.split(None, 9)
        if len(values) < 9 or not values[0].isdigit():
            continue
        pid, parent, rss, cpu = values[:4]
        command = values[9] if len(values) > 9 else ""
        result[int(pid)] = Process(int(parent), " ".join(values[4:9]), seconds(cpu),
                                   int(rss) / 1024, " ".join(command[:800].split()[:10]))
    return result


def owner(pid: int, root: int, tree: dict[int, Process], electron: dict[int, dict[str, Any]]) -> str | None:
    cursor = pid
    seen: set[int] = set()
    group = "main"
    while cursor != root:
        if cursor in seen or cursor not in tree:
            return None  # disappeared or reparented between the two ps calls
        seen.add(cursor)
        entry = tree[cursor]
        if cursor in electron:
            if cursor == pid and electron[pid]["type"] in ("GPU", "Tab", "Renderer"):
                group = "window"
        elif AGENT.search(entry.launch):
            group = "agents"
        elif group == "main" and BACKEND.search(entry.launch):
            group = "backend" if pid == cursor else "workers"
        elif group == "main" and BB.search(entry.launch):
            group = "bb"
        cursor = entry.parent
    return group


class Counter:
    def __init__(self) -> None:
        self.prior: dict[tuple[int, str], float] = {}
        self.usage: dict[tuple[int, str], Usage] = {}
        self.last = 0.0

    def snapshot(self, request: dict[str, Any]) -> dict[str, Any]:
        root = int(request["root"])
        if root <= 1:
            raise ValueError
        if psutil is not None:
            tree = from_psutil(root)
        elif sys.platform == "darwin":
            tree = from_darwin(root)
        else:
            raise ImportError
        if root not in tree:
            raise RuntimeError("Missing Electron process")
        now = time.monotonic()
        elapsed = (now - self.last) if self.last else 0
        electron = {p["pid"]: p for p in request["electron"]}
        result = {g: {"cpu_ms": 0.0, "mb": 0.0, "count": 0, "measured": 0,
                      "footprint": 0.0, "idle": 0, "interrupt": 0} for g in GROUPS}
        current = {}
        usage = {}
        for pid, proc in tree.items():
            group = owner(pid, root, tree, electron)
            if group is None:
                continue
            native = electron.get(pid, {})
            # An optional Electron counter is cumulative CPU seconds. Do not
            # divide by the number of logical CPUs (one busy core == 100%).
            value = native.get("cpu")
            cpu = proc.seconds if value is None else float(value)
            key = (pid, str(native.get("born", proc.birth)))
            current[key] = cpu
            before = self.prior.get(key, 0.0 if self.last else cpu)
            delta = max(0.0, cpu - before)
            mb = float(native.get("mb", proc.mb))
            counters = process_usage(pid)
            if counters is not None:
                usage[key] = counters
            previous = self.usage.get(key)
            for bucket in [group] + (["backend"] if group == "workers" else []) + (
                    ["total"] if group != "agents" else []):
                result[bucket]["cpu_ms"] += delta * 1000
                result[bucket]["mb"] += mb
                result[bucket]["count"] += 1
                if counters is not None and (previous is not None or key not in self.prior):
                    result[bucket]["measured"] += 1
                    result[bucket]["footprint"] += counters.footprint_mib
                    start = previous.idle_wakeups if previous else 0
                    result[bucket]["idle"] += max(0, counters.idle_wakeups - start)
                    base = previous.interrupt_wakeups if previous else 0
                    result[bucket]["interrupt"] += max(0, counters.interrupt_wakeups - base)
        if not result["backend"]["count"] or not result["window"]["count"]:
            raise RuntimeError("Incomplete process tree")
        self.last, self.prior, self.usage = now, current, usage
        return {"elapsed": elapsed, "groups": result, "psutil": psutil is not None}


def main() -> None:
    counter = Counter()
    for line in sys.stdin:
        try:
            result = counter.snapshot(json.loads(line))
        except ImportError:
            result = {"error": "psutil is required outside macOS."}
        except Exception:
            result = {"error": "Resource sampling failed. Check access to Electron and its backend."}
        print(json.dumps(result, allow_nan=False, separators=(",", ":")), flush=True)


if __name__ == "__main__":
    main()
