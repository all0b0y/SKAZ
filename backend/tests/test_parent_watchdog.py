"""A backend whose desktop parent has died must not keep running.

An orphaned backend keeps the Codex queue ownership lock and the database open,
so the next desktop launch cannot own them. Real subprocesses, no mocks.
"""

from __future__ import annotations

import os
import signal
import subprocess
import sys
import time
from pathlib import Path

from skaz import parent_watchdog

PARENT = r"""
import os, subprocess, sys
child = subprocess.Popen(
    [sys.executable, "-m", "skaz", "--port", "0", "--log-level", "warning"],
    env={**os.environ, "SKAZ_PARENT_PID": str(os.getpid())},
    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
)
sys.stdout.write(f"{child.pid}\n")
sys.stdout.flush()
child.stdout.readline()  # the backend announced where it listens
os._exit(0)  # the parent dies without stopping its child, like a crashed Electron
"""


def _alive(pid: int) -> bool:
    return parent_watchdog._pid_alive(pid)


def test_pid_alive_reports_self_and_exited_child() -> None:
    assert parent_watchdog._pid_alive(os.getpid()) is True

    proc = subprocess.Popen([sys.executable, "-c", "pass"])
    proc.wait(timeout=10)
    assert parent_watchdog._pid_alive(proc.pid) is False


def test_parent_gone_checks_declared_pid() -> None:
    ppid = os.getppid()
    assert parent_watchdog.parent_gone(ppid, os.getpid()) is False

    proc = subprocess.Popen([sys.executable, "-c", "pass"])
    proc.wait(timeout=10)
    assert parent_watchdog.parent_gone(ppid, proc.pid) is True


def test_backend_exits_after_its_parent_dies(tmp_path: Path) -> None:
    env = {
        **os.environ,
        "SKAZ_TOKEN": "t" * 32,
        "SKAZ_DATA_DIR": str(tmp_path / "data"),
        "SKAZ_DOCUMENTS_DIR": str(tmp_path / "docs"),
        "PYTHON_KEYRING_BACKEND": "keyring.backends.null.Keyring",
    }
    parent = subprocess.run(
        [sys.executable, "-c", PARENT], env=env, capture_output=True, text=True, timeout=60,
    )
    child = int(parent.stdout.split()[0])
    try:
        deadline = time.monotonic() + 20
        while _alive(child) and time.monotonic() < deadline:
            time.sleep(0.2)
        assert not _alive(child), "backend kept running after its parent died"
    finally:
        if _alive(child):
            os.kill(child, signal.SIGTERM if sys.platform == "win32" else 9)
