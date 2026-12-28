"""Exercise teardown in a fresh interpreter with the shipped local encoder."""

import os
import subprocess
import sys
from pathlib import Path


def test_shared_session_released_before_interpreter_finalization(tmp_path: Path) -> None:
    script = """
import atexit
import weakref
from skaz.knowledge.me.semantic import ENCODER

def check_release():
    print("released", session() is None)

atexit.register(check_release)
assert ENCODER.mode == "unloaded"
assert ENCODER.vector("Как составить расписание занятий?")
session = weakref.ref(ENCODER._runtime[1])
assert ENCODER.vector("Какие темы стоит повторить?")
assert ENCODER._runtime[1] is session()
"""
    process = subprocess.run(
        [sys.executable, "-c", script],
        cwd=tmp_path,
        env={
            **os.environ,
            "HOME": str(tmp_path),
            "TMPDIR": str(tmp_path),
            "PYTHONPATH": str(Path(__file__).resolve().parents[2] / "src"),
            "SKAZ_PROFILE": "test",
        },
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert process.returncode == 0, process.stderr
    assert "released True" in process.stdout.splitlines(), (process.stdout, process.stderr)
