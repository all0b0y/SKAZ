"""Pure, bounded expression parser/evaluator and data-model helper for A2UI canvases.

No ``eval``, no attribute/method lookup, and no arbitrary side effects. Supports arithmetic,
comparisons, boolean logic, ternary expressions, and a fixed whitelist of pure math functions.
"""
from __future__ import annotations

import math
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

MAX_EXPR_CHARS = 300
MAX_TOKENS = 200
MAX_DEPTH = 16
MAX_STEPS = 500
MAX_EVAL_DEPTH = 12

_CONSTANTS: dict[str, float | bool] = {
    "pi": math.pi,
    "PI": math.pi,
    "e": math.e,
    "E": math.e,
    "true": True,
    "false": False,
}

_FORBIDDEN_VARS = frozenset({"__proto__", "constructor", "prototype"})


def _clamp(value: float, lo: float, hi: float) -> float:
    if lo > hi:
        lo, hi = hi, lo
    return min(max(value, lo), hi)


def _lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def _sign(x: float) -> float:
    return 1.0 if x > 0 else (-1.0 if x < 0 else 0.0)


def _round(x: float, digits: float = 0.0) -> float:
    if not math.isfinite(digits):
        raise ValueError("non-finite digits")
    d = int(digits)
    if d < 0 or d > 10:
        raise ValueError("digits out of range")
    factor = 10.0 ** d
    # Match JS Math.round(x * f) / f (half toward +infinity) for frontend/backend parity.
    rounded = math.floor(x * factor + 0.5)
    return rounded / factor if d else float(rounded)


def _mod(a: float, b: float) -> float:
    if b == 0:
        raise ZeroDivisionError("modulo by zero")
    # Match JS remainder semantics (sign follows dividend).
    return math.fmod(a, b)


# (fn, min_args, max_args) — max_args=None means variadic >= min_args
_FUNCTIONS: dict[str, tuple[Callable[..., float], int, int | None]] = {
    "abs": (abs, 1, 1),
    "sqrt": (math.sqrt, 1, 1),
    "cbrt": (lambda x: math.copysign(abs(x) ** (1.0 / 3.0), x), 1, 1),
    "pow": (math.pow, 2, 2),
    "sin": (math.sin, 1, 1),
    "cos": (math.cos, 1, 1),
    "tan": (math.tan, 1, 1),
    "asin": (math.asin, 1, 1),
    "acos": (math.acos, 1, 1),
    "atan": (math.atan, 1, 1),
    "atan2": (math.atan2, 2, 2),
    "sinh": (math.sinh, 1, 1),
    "cosh": (math.cosh, 1, 1),
    "tanh": (math.tanh, 1, 1),
    "exp": (math.exp, 1, 1),
    "ln": (math.log, 1, 1),
    "log": (lambda x, base=math.e: math.log(x) / math.log(base), 1, 2),
    "log10": (math.log10, 1, 1),
    "log2": (math.log2, 1, 1),
    "floor": (lambda x: float(math.floor(x)), 1, 1),
    "ceil": (lambda x: float(math.ceil(x)), 1, 1),
    "round": (_round, 1, 2),
    "trunc": (lambda x: float(math.trunc(x)), 1, 1),
    "sign": (_sign, 1, 1),
    "min": (min, 1, None),
    "max": (max, 1, None),
    "clamp": (_clamp, 3, 3),
    "lerp": (_lerp, 3, 3),
    "mod": (_mod, 2, 2),
}

_NUMBER_RE = re.compile(r"(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?")
_IDENT_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*")
_FORMAT_FIELD_RE = re.compile(r"\{([A-Za-z_][A-Za-z0-9_.]*)(?::\.([0-6])f)?\}")


@dataclass(frozen=True)
class _Tok:
    kind: str  # num, str, id, op, lpar, rpar, comma, q, colon, eof
    val: Any


def _tokenize(expr: str) -> list[_Tok]:
    if not isinstance(expr, str):
        raise ValueError("Expression must be a string.")
    if len(expr) > MAX_EXPR_CHARS:
        raise ValueError(f"Expression exceeds {MAX_EXPR_CHARS} characters.")
    tokens: list[_Tok] = []
    i = 0
    n = len(expr)
    while i < n:
        ch = expr[i]
        if ch.isspace():
            i += 1
            continue
        if ch in "(),?:":
            kind = {"(": "lpar", ")": "rpar", ",": "comma", "?": "q", ":": "colon"}[ch]
            tokens.append(_Tok(kind, ch))
            i += 1
        elif expr[i:i + 2] in ("<=", ">=", "==", "!=", "&&", "||"):
            tokens.append(_Tok("op", expr[i:i + 2]))
            i += 2
        elif ch in "+-*/%^<>!":
            tokens.append(_Tok("op", ch))
            i += 1
        elif ch in ("'", '"'):
            quote = ch
            i += 1
            chars: list[str] = []
            while i < n and expr[i] != quote:
                if expr[i] == "\\" and i + 1 < n:
                    nxt = expr[i + 1]
                    chars.append({"n": "\n", "t": "\t"}.get(nxt, nxt))
                    i += 2
                else:
                    chars.append(expr[i])
                    i += 1
            if i >= n or expr[i] != quote:
                raise ValueError("Unterminated string literal in expression.")
            i += 1
            tokens.append(_Tok("str", "".join(chars)))
        elif ch.isdigit() or (ch == "." and i + 1 < n and expr[i + 1].isdigit()):
            m = _NUMBER_RE.match(expr, i)
            if not m:
                raise ValueError(f"Invalid number at position {i}.")
            num = float(m.group(0))
            if not math.isfinite(num):
                raise ValueError("Non-finite number in expression.")
            tokens.append(_Tok("num", num))
            i = m.end()
        elif ch.isalpha() or ch == "_":
            m = _IDENT_RE.match(expr, i)
            if not m:
                raise ValueError(f"Invalid identifier at position {i}.")
            name = m.group(0)
            if any(part in _FORBIDDEN_VARS for part in name.split(".")):
                raise ValueError(f"Forbidden identifier '{name}'.")
            tokens.append(_Tok("id", name))
            i = m.end()
        else:
            raise ValueError(f"Unexpected character '{ch}' in expression.")
        if len(tokens) > MAX_TOKENS:
            raise ValueError(f"Expression exceeds {MAX_TOKENS} tokens.")
    tokens.append(_Tok("eof", ""))
    return tokens


@dataclass(frozen=True)
class _Lit:
    value: float | bool | str


@dataclass(frozen=True)
class _Var:
    name: str


@dataclass(frozen=True)
class _Unary:
    op: str
    arg: Any


@dataclass(frozen=True)
class _Bin:
    op: str
    left: Any
    right: Any


@dataclass(frozen=True)
class _Cond:
    cond: Any
    yes: Any
    no: Any


@dataclass(frozen=True)
class _Call:
    name: str
    args: tuple[Any, ...]


class _Parser:
    def __init__(self, tokens: list[_Tok]) -> None:
        self.tokens = tokens
        self.pos = 0
        self.vars: set[str] = set()

    def cur(self) -> _Tok:
        return self.tokens[self.pos]

    def eat(self, kind: str, val: str | None = None) -> _Tok:
        tok = self.cur()
        if tok.kind != kind or (val is not None and tok.val != val):
            raise ValueError(f"Expected {val or kind} in expression, got '{tok.val or tok.kind}'.")
        self.pos += 1
        return tok

    def parse(self) -> Any:
        node = self._ternary(1)
        if self.cur().kind != "eof":
            raise ValueError(f"Unexpected token '{self.cur().val}' in expression.")
        return node

    def _check_depth(self, depth: int) -> None:
        if depth > MAX_DEPTH:
            raise ValueError(f"Expression nesting exceeds {MAX_DEPTH} levels.")

    def _ternary(self, depth: int) -> Any:
        self._check_depth(depth)
        cond = self._or(depth + 1)
        if self.cur().kind == "q":
            self.pos += 1
            yes = self._ternary(depth + 1)
            self.eat("colon")
            no = self._ternary(depth + 1)
            return _Cond(cond, yes, no)
        return cond

    def _or(self, depth: int) -> Any:
        node = self._and(depth)
        while self.cur().kind == "op" and self.cur().val == "||":
            self.pos += 1
            node = _Bin("||", node, self._and(depth))
        return node

    def _and(self, depth: int) -> Any:
        node = self._eq(depth)
        while self.cur().kind == "op" and self.cur().val == "&&":
            self.pos += 1
            node = _Bin("&&", node, self._eq(depth))
        return node

    def _eq(self, depth: int) -> Any:
        node = self._cmp(depth)
        while self.cur().kind == "op" and self.cur().val in ("==", "!="):
            op = self.cur().val
            self.pos += 1
            node = _Bin(op, node, self._cmp(depth))
        return node

    def _cmp(self, depth: int) -> Any:
        node = self._add(depth)
        while self.cur().kind == "op" and self.cur().val in ("<", "<=", ">", ">="):
            op = self.cur().val
            self.pos += 1
            node = _Bin(op, node, self._add(depth))
        return node

    def _add(self, depth: int) -> Any:
        node = self._mul(depth)
        while self.cur().kind == "op" and self.cur().val in ("+", "-"):
            op = self.cur().val
            self.pos += 1
            node = _Bin(op, node, self._mul(depth))
        return node

    def _mul(self, depth: int) -> Any:
        node = self._unary(depth)
        while self.cur().kind == "op" and self.cur().val in ("*", "/", "%"):
            op = self.cur().val
            self.pos += 1
            node = _Bin(op, node, self._unary(depth))
        return node

    def _unary(self, depth: int) -> Any:
        self._check_depth(depth)
        if self.cur().kind == "op" and self.cur().val in ("+", "-", "!"):
            op = self.cur().val
            self.pos += 1
            return _Unary(op, self._unary(depth + 1))
        return self._pow(depth)

    def _pow(self, depth: int) -> Any:
        base = self._primary(depth)
        if self.cur().kind == "op" and self.cur().val == "^":
            self.pos += 1
            return _Bin("^", base, self._unary(depth + 1))
        return base

    def _primary(self, depth: int) -> Any:
        self._check_depth(depth)
        tok = self.cur()
        if tok.kind in ("num", "str"):
            self.pos += 1
            return _Lit(tok.val)
        if tok.kind == "lpar":
            self.pos += 1
            inner = self._ternary(depth + 1)
            self.eat("rpar")
            return inner
        if tok.kind == "id":
            self.pos += 1
            name: str = tok.val
            if self.cur().kind == "lpar":
                if "." in name or name not in _FUNCTIONS:
                    raise ValueError(f"Unknown or disallowed function '{name}' in expression.")
                self.pos += 1
                args: list[Any] = []
                if self.cur().kind != "rpar":
                    args.append(self._ternary(depth + 1))
                    while self.cur().kind == "comma":
                        self.pos += 1
                        args.append(self._ternary(depth + 1))
                self.eat("rpar")
                _, min_a, max_a = _FUNCTIONS[name]
                if len(args) < min_a or (max_a is not None and len(args) > max_a):
                    raise ValueError(f"Function '{name}' takes {min_a}..{max_a or 'N'} arguments.")
                return _Call(name, tuple(args))
            if name in _CONSTANTS:
                return _Lit(_CONSTANTS[name])
            self.vars.add(name)
            return _Var(name)
        raise ValueError(f"Unexpected '{tok.val or tok.kind}' in expression.")


def validate_expr(expr: str) -> set[str]:
    """Parse and validate ``expr``; return referenced variable names or raise ``ValueError``."""
    tokens = _tokenize(expr)
    if len(tokens) == 1:
        raise ValueError("Expression must not be empty.")
    parser = _Parser(tokens)
    parser.parse()
    return parser.vars


def _truthy(val: Any) -> bool:
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        return math.isfinite(val) and val != 0
    if isinstance(val, str):
        return len(val) > 0
    return bool(val)


def _num(val: Any) -> float:
    if isinstance(val, bool):
        return 1.0 if val else 0.0
    if isinstance(val, (int, float)) and math.isfinite(val):
        return float(val)
    raise ValueError("expected finite number")


def _lookup_var(env: Mapping[str, Any], name: str) -> Any:
    if name in env:
        return env[name]
    cur: Any = env
    for part in name.split("."):
        if isinstance(cur, Mapping) and part in cur:
            cur = cur[part]
        else:
            return None
    return cur


def _eval_node(node: Any, env: Mapping[str, Any], steps: list[int]) -> Any:
    steps[0] += 1
    if steps[0] > MAX_STEPS:
        raise ValueError("step limit exceeded")
    if isinstance(node, _Lit):
        return node.value
    if isinstance(node, _Var):
        val = _lookup_var(env, node.name)
        if val is None:
            raise ValueError(f"missing variable {node.name}")
        return val
    if isinstance(node, _Unary):
        v = _eval_node(node.arg, env, steps)
        if node.op == "!":
            return not _truthy(v)
        n = _num(v)
        return -n if node.op == "-" else n
    if isinstance(node, _Cond):
        branch = node.yes if _truthy(_eval_node(node.cond, env, steps)) else node.no
        return _eval_node(branch, env, steps)
    if isinstance(node, _Bin):
        if node.op == "&&":
            left = _eval_node(node.left, env, steps)
            return False if not _truthy(left) else _truthy(_eval_node(node.right, env, steps))
        if node.op == "||":
            left = _eval_node(node.left, env, steps)
            return True if _truthy(left) else _truthy(_eval_node(node.right, env, steps))
        lv = _eval_node(node.left, env, steps)
        rv = _eval_node(node.right, env, steps)
        if node.op == "==":
            return lv == rv
        if node.op == "!=":
            return lv != rv
        if node.op in ("<", "<=", ">", ">="):
            if isinstance(lv, str) and isinstance(rv, str):
                return {"<": lv < rv, "<=": lv <= rv, ">": lv > rv, ">=": lv >= rv}[node.op]
            ln, rn = _num(lv), _num(rv)
            return {"<": ln < rn, "<=": ln <= rn, ">": ln > rn, ">=": ln >= rn}[node.op]
        ln, rn = _num(lv), _num(rv)
        if node.op == "+":
            res = ln + rn
        elif node.op == "-":
            res = ln - rn
        elif node.op == "*":
            res = ln * rn
        elif node.op == "/":
            if rn == 0:
                raise ZeroDivisionError("division by zero")
            res = ln / rn
        elif node.op == "%":
            if rn == 0:
                raise ZeroDivisionError("modulo by zero")
            res = ln % rn
        elif node.op == "^":
            res = math.pow(ln, rn)
        else:
            raise ValueError(f"unknown operator {node.op}")
        if not math.isfinite(res):
            raise ValueError("non-finite result")
        return res
    if isinstance(node, _Call):
        fn, _, _ = _FUNCTIONS[node.name]
        fargs = [_num(_eval_node(arg, env, steps)) for arg in node.args]
        res = fn(*fargs)
        if not math.isfinite(res):
            raise ValueError("non-finite function result")
        return float(res)
    raise ValueError("invalid AST node")


def eval_expr(expr: str, env: Mapping[str, Any]) -> float | bool | str | None:
    """Evaluate ``expr`` safely against ``env``; returns ``None`` on runtime domain/missing-var errors."""
    try:
        ast = _Parser(_tokenize(expr)).parse()
        res = _eval_node(ast, env, [0])
    except (ValueError, ZeroDivisionError, OverflowError, ArithmeticError):
        return None
    if isinstance(res, float) and not math.isfinite(res):
        return None
    return res


def resolve_path(data_model: Mapping[str, Any], path: str) -> Any:
    """Resolve an RFC 6901 JSON Pointer inside ``data_model``."""
    if not path or path == "/":
        return data_model
    if not path.startswith("/"):
        return None
    cur: Any = data_model
    for raw_seg in path[1:].split("/"):
        seg = raw_seg.replace("~1", "/").replace("~0", "~")
        if seg in _FORBIDDEN_VARS or seg == "..":
            return None
        if isinstance(cur, Mapping):
            if seg not in cur:
                return None
            cur = cur[seg]
        elif isinstance(cur, list):
            if not seg.isdigit():
                return None
            idx = int(seg)
            if idx < 0 or idx >= len(cur):
                return None
            cur = cur[idx]
        else:
            return None
    return cur


def _format_num(value: float, digits: int | None = None) -> str:
    if digits is not None:
        return f"{value:.{digits}f}"
    if value == int(value) and abs(value) < 1e15:
        return str(int(value))
    return f"{value:.4f}".rstrip("0").rstrip(".")


def eval_dynamic(value: Any, data_model: Mapping[str, Any], depth: int = 0) -> Any:
    """Resolve a literal, ``{"@path": ...}`` or ``{"@call": ...}`` against ``data_model``."""
    if depth > MAX_EVAL_DEPTH or value is None or isinstance(value, (bool, int, float, str)):
        return value
    if not isinstance(value, Mapping):
        return value
    if "@path" in value and isinstance(value["@path"], str):
        return resolve_path(data_model, value["@path"])
    call = value.get("@call")
    if not isinstance(call, str):
        return value
    raw_args = value.get("args")
    args: dict[str, Any] = {}
    if isinstance(raw_args, Mapping):
        for k, v in raw_args.items():
            args[str(k)] = eval_dynamic(v, data_model, depth + 1)
    env: dict[str, Any] = dict(data_model)
    env.update(args)
    if call == "calc":
        expr = args.get("expr")
        return eval_expr(expr, env) if isinstance(expr, str) else None
    if call == "format":
        template = args.get("template")
        if not isinstance(template, str):
            return None
        raw_digits = args.get("digits")
        default_digits = (
            int(raw_digits)
            if isinstance(raw_digits, (int, float))
            and not isinstance(raw_digits, bool)
            and 0 <= raw_digits <= 6
            else None
        )

        def replace(match: re.Match[str]) -> str:
            var_name = match.group(1)
            fmt_digits = int(match.group(2)) if match.group(2) is not None else default_digits
            resolved = _lookup_var(env, var_name)
            if resolved is None:
                return "—"
            if isinstance(resolved, bool):
                return "true" if resolved else "false"
            if isinstance(resolved, (int, float)):
                return _format_num(float(resolved), fmt_digits) if math.isfinite(resolved) else "—"
            return str(resolved)

        return _FORMAT_FIELD_RE.sub(replace, template)
    if call == "when":
        cond = args.get("cond")
        if isinstance(cond, str):
            evaluated = eval_expr(cond, env)
            passed = _truthy(evaluated) if evaluated is not None else _truthy(cond)
        else:
            passed = _truthy(cond)
        return args.get("then") if passed else args.get("else")
    return None
