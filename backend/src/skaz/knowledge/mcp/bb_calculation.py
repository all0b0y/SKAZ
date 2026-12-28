"""Transport for single-turn isolated Python programs and optional checks."""
from __future__ import annotations

import asyncio
import hashlib
import json
import threading
from collections.abc import Callable, Coroutine
from contextlib import suppress
from typing import TYPE_CHECKING, Annotated, Any

from pydantic import ConfigDict, Field, field_validator

from ...native_io import disk_call
from ..agents.calculation_program import (
    MAX_CHECK,
    MAX_CHECKS,
    MAX_OUTPUT,
    MAX_SOURCE,
    MODULES,
    NameDiagnostic,
)
from ..agents.tools import SkazTool, ToolContext, ToolInputError, ToolOutcome, _Args

if TYPE_CHECKING:
    from ..permissions.store import RunRef

CALCULATE = "skaz_calculate"
_TIMEOUT_S = 8.0


class CalculationInput(_Args):
    # Preserve Python indentation. Validation errors and representations must not echo the code.
    model_config = ConfigDict(str_strip_whitespace=False, hide_input_in_errors=True)
    code: str = Field(strict=True, min_length=1, max_length=MAX_SOURCE, repr=False)
    checks: list[Annotated[str, Field(strict=True, min_length=1, max_length=MAX_CHECK)]] = Field(
        default_factory=list, strict=True, max_length=MAX_CHECKS, repr=False,
        description=(
            "Optional Python expressions over variables from code. Each must evaluate to True. "
            "Check the stated constraints or compare with an independent calculation from the inputs. "
            "Never guess an expected result. A failed check withholds output."
        ),
    )

    @field_validator("code")
    @classmethod
    def _nonempty(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Expected a nonempty Python program.")
        return value


def _failure(message: str, *, line: int | None = None, check: int | None = None) -> ToolInputError:
    data: dict[str, object] = {"ok": False, "output": "", "error": message, "truncated": False}
    if line is not None:
        data["line"] = line
    if check is not None:
        data["failed_check"] = check
    return ToolInputError(json.dumps(data))


def _index(value: object, maximum: int) -> int | None:
    return value if type(value) is int and 1 <= value <= maximum else None


class CalculationCalls:
    """Only calculation calls are cancellable here. One MCP request ID is local to its grant."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._calls: dict[tuple[str, bytes, str | int], asyncio.Task[ToolOutcome]] = {}

    @staticmethod
    def _stop(task: asyncio.Task[ToolOutcome]) -> None:
        # Dispatch/revocation can run in a DB worker. Cancellation belongs to the request's own loop.
        with suppress(RuntimeError):  # the loop may already have shut down
            task.get_loop().call_soon_threadsafe(task.cancel)

    def cancel(self, run_id: str, token: str, identity: int | str) -> None:
        key = run_id, hashlib.sha256(token.encode()).digest(), identity
        with self._lock:
            # Invalidate the result immediately, even if the child finished a loop tick earlier.
            if task := self._calls.pop(key, None):
                self._stop(task)

    def end_turn(self, run_id: str) -> None:
        with self._lock:
            for key, task in tuple(self._calls.items()):
                if key[0] == run_id:
                    del self._calls[key]
                    self._stop(task)

    async def run(self, run_id: str, token: str, identity: int | str,
                  invoke: Callable[[], Coroutine[Any, Any, ToolOutcome]]) -> ToolOutcome:
        key = run_id, hashlib.sha256(token.encode()).digest(), identity
        with self._lock:
            if key in self._calls:
                return ToolOutcome(str(_failure("Calculation request already active.")), is_error=True)
            task = self._calls[key] = asyncio.create_task(invoke())
        try:
            # Includes argument validation, scope and both receipt lookups as well as the worker.
            async with asyncio.timeout(_TIMEOUT_S):
                outcome = await task
            with self._lock:
                if self._calls.get(key) is not task:
                    return ToolOutcome(str(_failure("Calculation cancelled.")), is_error=True)
            return outcome
        except TimeoutError:
            return ToolOutcome(str(_failure("Calculation timed out.")), is_error=True)
        except asyncio.CancelledError:
            parent = asyncio.current_task()
            if parent is not None and parent.cancelling():
                raise
            return ToolOutcome(str(_failure("Calculation cancelled.")), is_error=True)
        finally:
            with self._lock:
                if self._calls.get(key) is task:
                    del self._calls[key]


def calculation_tool(turn: Callable[[str], RunRef | None]) -> SkazTool:
    async def run(context: ToolContext | None, args: CalculationInput) -> dict[str, Any]:
        ref = await disk_call(turn, context.run_id) if context else None
        if ref is None:
            raise _failure("This chat turn is no longer active.")
        try:
            from ..agents.calculation import calculate

            result = (await calculate(args.code, checks=args.checks) if args.checks
                      else await calculate(args.code))
        except TimeoutError:
            raise _failure("Calculation timed out.") from None
        except Exception:
            # A runner exception can include the source. Never publish or log its text.
            raise _failure("The isolated calculator is unavailable.") from None
        if not ref.same_run(await disk_call(turn, ref.run_id)):
            raise _failure("This chat turn is no longer active.")
        if result.get("ok") is not True:
            from ..agents.calculation import SAFE_ERRORS

            # Neither arbitrary exception text nor partial stdout may cross the boundary.
            error = result.get("error")
            safe = isinstance(error, NameDiagnostic) or (isinstance(error, str) and error in SAFE_ERRORS)
            message = error if safe and isinstance(error, str) else "Calculation failed."
            raise _failure(message, line=_index(result.get("line"), len(args.code) + 1),
                           check=_index(result.get("failed_check"), len(args.checks)))
        output = result.get("output")
        if not isinstance(output, str) or len(output.encode()) > MAX_OUTPUT:
            raise _failure("The calculator returned an invalid result.")
        response: dict[str, object] = {
            "ok": True, "output": output, "truncated": result.get("truncated") is True,
        }
        if args.checks:
            if _index(result.get("checks_passed"), MAX_CHECKS) != len(args.checks):
                raise _failure("The program did not confirm all checks.")
            response["checks_passed"] = len(args.checks)
        return response

    return SkazTool(
        CALCULATE,
        "Run isolated Python (Monty) for exact calculations, processing text and tables, searching "
        "combinations and verifying constraints. Supports loops, functions, comprehensions and assert. "
        "Generator expressions build lists. No yield. For a first match use a loop with break, "
        "not next(x for x in ...). "
        "Optional checks run after code. Returns printed output or the last expression and checks_passed. "
        "On failure, line or failed_check is 1-based. "
        f"Modules (subset): {', '.join(MODULES)}. "
        f"{MAX_SOURCE} chars total, 2 s, 24 MB, depth 96, {MAX_OUTPUT} output bytes. "
        "No files, network, clock, randomness or saved state.",
        CalculationInput, run=run, timeout_s=_TIMEOUT_S,
        # A single UTF-8 byte can occupy six bytes in an escaped JSON string.
        max_output_bytes=6 * MAX_OUTPUT + 1024,
    )
