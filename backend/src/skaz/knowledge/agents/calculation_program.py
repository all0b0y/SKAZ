"""Syntax checks and source locations for one bounded Monty program."""

from __future__ import annotations

import ast
import re
from bisect import bisect_right
from collections.abc import Sequence
from dataclasses import dataclass

MAX_SOURCE = 12_000
MAX_CHECKS = 16
MAX_CHECK = 512
MAX_OUTPUT = 8192
MODULES = (
    "bisect", "collections", "csv", "datetime", "decimal", "functools", "itertools", "json", "math", "re",
    "statistics", "unicodedata",
)
_BLOCKED = frozenset({
    "breakpoint", "compile", "delattr", "eval", "exec", "getattr", "globals", "hash", "help", "id", "input",
    "locals", "open", "setattr", "vars",
})
_LOCAL = "__skaz_local_"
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


class NameDiagnostic(str):
    """Only a validated identifier from our parser can accompany the fixed diagnostic."""

    def __new__(cls, name: str, reason: str = "host") -> NameDiagnostic:
        if not all(part.isidentifier() for part in name.split(".")):
            raise ValueError("Invalid diagnostic name")
        return super().__new__(cls, f"Unavailable name: {name[:80]}. {ERRORS[reason]}")


class InvalidProgram(ValueError):
    def __init__(self, reason: str, line: int | None = None, check: int | None = None,
                 name: str | None = None) -> None:
        self.message = NameDiagnostic(name, reason) if name else ERRORS[reason]
        super().__init__(self.message)
        self.line = line if check is None else None
        self.check = check


@dataclass(frozen=True)
class Program:
    source: str
    code_lines: int
    last_assert: bool
    check_starts: tuple[int, ...]

    def blocked_name(self, line: int, column: int) -> str | None:
        """Identify the failing expression from Monty's position, never from a worker message."""
        lines = self.source.split("\n")
        if not (0 < line <= len(lines) and column > 0):
            return None
        text = lines[line - 1][column - 1:]
        match = re.match(_LOCAL + r"(\w+)", text)
        return match[1] if match and match[1] in _BLOCKED else None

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
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name not in MODULES:
                    raise InvalidProgram("modules", node.lineno, check, alias.name)
        if isinstance(node, ast.ImportFrom) and (node.level or node.module not in MODULES):
            raise InvalidProgram("modules", node.lineno, check, node.module)
        if isinstance(node, ast.alias) and node.name.startswith("__"):
            raise InvalidProgram("host", node.lineno, check, node.name)
        if isinstance(node, (ast.Name, ast.Attribute)):
            name = node.id if isinstance(node, ast.Name) else node.attr
            if name.startswith("__") and not (name == "__name__" and isinstance(node.ctx, ast.Load)):
                raise InvalidProgram("host", node.lineno, check, name)
        if check is not None and isinstance(node, ast.NamedExpr):
            raise InvalidProgram("expression", check=check)


def _local_names(source: str) -> str:
    """Use private, builtin-free names. Monty resolves lexical scopes and executed branches.

    A missing assignment thus cannot fall back to a builtin, even in a check, closure or f-string.
    Edit byte offsets in reverse order so diagnostics keep the original line numbers.
    """
    lines = source.encode().split(b"\n")
    edits: list[tuple[int, int, int, str]] = []
    tree = ast.parse(source)
    parameters: dict[str, set[str]] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.FunctionDef):
            parameters[node.name] = {a.arg for a in (*node.args.args, *node.args.kwonlyargs)}
        elif isinstance(node, ast.Assign) and isinstance(node.value, ast.Lambda):
            args = node.value.args
            for target in node.targets:
                if isinstance(target, ast.Name):
                    parameters[target.id] = {a.arg for a in (*args.args, *args.kwonlyargs)}
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and node.id in _BLOCKED and node.end_col_offset is not None:
            edits.append((node.lineno, node.col_offset, node.end_col_offset, node.id))
        elif isinstance(node, ast.arg) and node.arg in _BLOCKED:
            edits.append((node.lineno, node.col_offset, node.col_offset + len(node.arg), node.arg))
        elif isinstance(node, ast.alias) and node.asname in _BLOCKED:
            if node.asname and node.end_lineno and node.end_col_offset:
                end = node.end_col_offset
                edits.append((node.end_lineno, end - len(node.asname), end, node.asname))
        elif isinstance(node, ast.FunctionDef) and node.name in _BLOCKED:
            start = lines[node.lineno - 1].index(node.name.encode(), node.col_offset + 3)
            edits.append((node.lineno, start, start + len(node.name), node.name))
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in parameters:
            # A call to a user-defined function must agree with its renamed parameters. Leave
            # keyword data for library calls such as dict(id=...) exactly as the user supplied it.
            for keyword in node.keywords:
                if keyword.arg and keyword.arg in _BLOCKED and keyword.arg in parameters[node.func.id]:
                    start = keyword.col_offset
                    edits.append((keyword.lineno, start, start + len(keyword.arg), keyword.arg))
    for line, start, end, name in sorted(edits, reverse=True):
        raw = lines[line - 1]
        lines[line - 1] = raw[:start] + (_LOCAL + name).encode() + raw[end:]
    return b"\n".join(lines).decode()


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
    rewritten = _local_names(body + "\nNone\n")
    return Program(rewritten, last.end_lineno or last.lineno, isinstance(last, ast.Assert),
                   tuple(starts))
