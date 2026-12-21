"""Syntax checks and source locations for one bounded Monty program."""

import ast
from bisect import bisect_right
from collections.abc import Sequence
from dataclasses import dataclass

MAX_SOURCE = 12_000
MAX_CHECKS = 16
MAX_CHECK = 512
MAX_OUTPUT = 8192
MODULES = (
    "bisect", "collections", "csv", "decimal", "functools", "itertools", "json", "math", "re", "statistics",
    "unicodedata",
)
_BLOCKED = frozenset({
    "breakpoint", "compile", "delattr", "eval", "exec", "getattr", "globals", "hash", "help", "id", "input",
    "locals", "open", "setattr", "vars",
})
ERRORS = {
    "modules": "Available modules: " + ", ".join(MODULES),
    "syntax": "Invalid or excessively nested Python syntax.",
    "host": "Only self-contained Python programs are available.",
    "empty": "Provide a Python program.",
    "size": f"Provide a nonempty program with at most {MAX_SOURCE} characters including checks.",
    "checks": f"Provide at most {MAX_CHECKS} checks.",
    "expression": f"Each check must be a single Python expression of 1 to {MAX_CHECK} characters.",
    "yield": ("Generator functions are unavailable. Accumulate matches and return a list "
              "or stop at the first match."),
}


class InvalidProgram(ValueError):
    def __init__(self, reason: str, line: int | None = None, check: int | None = None) -> None:
        super().__init__(ERRORS[reason])
        self.line = line if check is None else None
        self.check = check


@dataclass(frozen=True)
class Program:
    source: str
    code_lines: int
    last_assert: bool
    check_starts: tuple[int, ...]

    def locations(self, frames: Sequence[int]) -> tuple[int | None, int | None]:
        # Check expressions can call a function in the original source. Keep
        # both the outer check index and the innermost user line in that case.
        line = next((n for n in reversed(frames) if 1 <= n <= self.code_lines), None)
        check = bisect_right(self.check_starts, frames[0]) if frames else 0
        return line, check or None


def _validate(tree: ast.AST, check: int | None = None) -> None:
    # This is an early diagnostic. Only the Monty process executes the source.
    for node in ast.walk(tree):
        if isinstance(node, (ast.Yield, ast.YieldFrom)):
            raise InvalidProgram("yield", node.lineno, check)
        if isinstance(node, ast.Import) and any(alias.name not in MODULES for alias in node.names):
            raise InvalidProgram("modules", node.lineno, check)
        if isinstance(node, ast.ImportFrom) and (node.level or node.module not in MODULES):
            raise InvalidProgram("modules", node.lineno, check)
        if isinstance(node, ast.alias) and node.name.startswith("__"):
            raise InvalidProgram("host", node.lineno, check)
        if (isinstance(node, ast.Name) and (node.id.startswith("__") or node.id in _BLOCKED)) or (
            isinstance(node, ast.Attribute) and node.attr.startswith("__")
        ):
            raise InvalidProgram("host", node.lineno, check)
        if check is not None and isinstance(node, ast.NamedExpr):
            raise InvalidProgram("expression", check=check)


def _with_output(source: str, last: ast.stmt) -> str:
    # Format in the worker. A cyclic or deeply nested result must never be
    # deserialized into host Python. Python AST columns count UTF-8 bytes.
    if not (isinstance(last, ast.Expr) and last.end_lineno and last.end_col_offset is not None):
        return source
    raw = source.encode()
    lines = raw.split(b"\n")
    start = sum(len(s) + 1 for s in lines[: last.lineno - 1]) + last.col_offset
    end = sum(len(s) + 1 for s in lines[: last.end_lineno - 1]) + last.end_col_offset
    source = (raw[:start] + b"__skaz_result = (" + raw[start:end] + b")").decode()
    return source + "\nif __skaz_result is not None: print(__skaz_result)"


def prepare(code: str, checks: Sequence[str]) -> Program:
    if isinstance(checks, str) or len(checks) > MAX_CHECKS:
        raise InvalidProgram("checks")
    for i, expr in enumerate(checks, 1):
        if not isinstance(expr, str) or not 1 <= len(expr) <= MAX_CHECK or not expr.strip():
            raise InvalidProgram("expression", check=i)
    if not code.strip() or len(code) + sum(map(len, checks)) > MAX_SOURCE:
        raise InvalidProgram("size")
    source = code.replace("\r\n", "\n").replace("\r", "\n")
    try:
        tree = ast.parse(source)
    except SyntaxError as exc:
        raise InvalidProgram("syntax", exc.lineno) from None
    if not tree.body:
        raise InvalidProgram("empty")
    _validate(tree)
    last = tree.body[-1]
    body = _with_output(source, last)
    starts: list[int] = []
    for i, expr in enumerate(checks, 1):
        expr = expr.replace("\r\n", "\n").replace("\r", "\n").strip()
        try:
            _validate(ast.parse(expr, mode="eval"), i)
        except (SyntaxError, RecursionError, OverflowError) as exc:
            raise InvalidProgram("expression", check=i) from exc
        # Run the checks in the same process and same time/memory budget.
        # Reject truthy generators and data structures, require boolean True.
        starts.append(body.count("\n") + 2)
        body += f"\nassert (\n{expr}\n) is True"
    return Program(
        body + "\nNone\n", last.end_lineno or last.lineno, isinstance(last, ast.Assert), tuple(starts),
    )
