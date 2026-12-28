"""Stateless Python programs. Only Monty's isolated worker executes the code."""

import asyncio
import sys
import sysconfig
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from pathlib import Path
from threading import BoundedSemaphore

from pydantic_monty import (
    AsyncMonty,
    MontyError,
    MontyRuntimeError,
    MontySyntaxError,
    OSPolicy,
    ResourceLimits,
)

from .calculation_program import ERRORS, MAX_OUTPUT, InvalidProgram, NameDiagnostic, prepare

_LIMITS: ResourceLimits = {
    "max_feed_duration_secs": 2.0,
    "max_turn_duration_secs": 2.0,
    "max_memory": 24_000_000,
    "max_recursion_depth": 96,
    "max_suspensions": 0,
    "max_total_sleep_secs": 0.0,
}
_slots = BoundedSemaphore(2)
_POLICY: OSPolicy = {
    "datetime": datetime(2000, 1, 1, tzinfo=UTC),
    "timezone": "utc",
    "sleep": "zero",
    "process_time": "zero",
    "random_start": {"seed": 0},
}


@asynccontextmanager
async def _slot() -> AsyncIterator[None]:
    # More than one chat loop can run in this process. Never block a loop or
    # allow one cancelled waiter to take a slot after its task is gone.
    while not _slots.acquire(blocking=False):
        await asyncio.sleep(0.02)
    try:
        yield
    finally:
        _slots.release()


def _binary() -> Path:
    # Never resolve a user-supplied program or search PATH. The wheel installs
    # the worker in scripts, PyInstaller ships the same executable beside us.
    frozen = getattr(sys, "_MEIPASS", None)
    directory = Path(frozen) / "calculation" if frozen else Path(sysconfig.get_path("scripts"))
    return directory / ("monty.exe" if sys.platform == "win32" else "monty")


_REASONS = {
    **ERRORS,
    "output": "The program produced no output. Print the result or end with an expression.",
    "worker": "The calculation worker could not finish. Simplify the calculation or retry.",
    "operation": "Unsupported operation or invalid calculation.",
    "iterator": ("Generator expressions build lists here. Use next(iter(values), default) for a small list "
                 "or a for loop with break for an early match."),
    "AssertionError": "The assertion was false.",
    "IndexError": "An index is outside the sequence.",
    "KeyError": "A mapping key is missing.",
    "ZeroDivisionError": "Division by zero.",
    "OverflowError": "Numeric overflow.",
    "ValueError": "Invalid value for this calculation.",
    "AttributeError": "This attribute or method is unavailable.",
    "TypeError": "Check the argument types and operation.",
    "MemoryError": "The calculation exceeded the memory limit.",
    "RecursionError": "The calculation exceeded the recursion limit.",
    "TimeoutError": "The calculation exceeded the time limit.",
    "NameError": "A name was not defined in this program.",
    "NotImplementedError": "This Python feature is unsupported.",
    "SyntaxError": "Invalid or unsupported Python syntax.",
}


SAFE_ERRORS = frozenset(_REASONS.values())


def _failure(message: str, line: int | None = None, check: int | None = None) -> dict[str, object]:
    result: dict[str, object] = {"ok": False, "error": message, "output": "", "truncated": False}
    if line is not None:
        result["line"] = line
    if check is not None:
        result["failed_check"] = check
    return result


async def calculate(code: str, *, checks: Sequence[str] = ()) -> dict[str, object]:
    """One program per process. Results and failed partial output never persist."""
    collected = bytearray()
    truncated = False

    def write(stream: str, chunk: str) -> None:
        nonlocal truncated
        if stream != "stdout" or truncated:
            return
        value = chunk.encode()
        room = MAX_OUTPUT - len(collected)
        collected.extend(value[:room])
        truncated = len(value) > room

    try:
        program = prepare(code, checks)
    except InvalidProgram as exc:
        return _failure(exc.message, exc.line, exc.check)
    except (SyntaxError, RecursionError, OverflowError, ValueError):
        return _failure(_REASONS["syntax"])
    try:
        async with (
            asyncio.timeout(6),
            _slot(),
            AsyncMonty(binary_path=str(_binary()), max_processes=1, request_timeout=3.0) as workers,
            workers.checkout(limits=_LIMITS, os_policy=_POLICY) as session,
        ):
            await session.feed_run(program.source, print_callback=write)
    except (MontyRuntimeError, MontySyntaxError) as exc:
        detail = exc.display(format="type-msg")
        kind = detail.partition(":")[0]
        if detail == "TypeError: 'list' object is not an iterator":
            kind = "iterator"
        frames = exc.traceback()
        line, check = program.locations([frame.line for frame in frames])
        if (frames and (kind in ("NameError", "UnboundLocalError") or "suspension limit" in detail)
                and (name := program.blocked_name(frames[-1].line, frames[-1].column))):
            return _failure(NameDiagnostic(name), line, check)
        return _failure(_REASONS.get(kind, _REASONS["operation"]), line, check)
    except TimeoutError:
        return _failure(_REASONS["TimeoutError"])
    except (MontyError, OSError, RuntimeError, ValueError):
        return _failure(_REASONS["worker"])
    output = collected.decode(errors="ignore").rstrip("\n")
    passed = len(program.check_starts)
    if not output:
        if passed:
            output = "All checks passed."
        elif program.last_assert:
            output = "Assertion passed."
        else:
            return _failure(_REASONS["output"])
    result: dict[str, object] = {"ok": True, "output": output, "truncated": truncated}
    if passed:
        result["checks_passed"] = passed
    return result
