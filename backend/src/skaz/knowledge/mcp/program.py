"""Bounded JSON programs. Python-like syntax, no Python bytecode, objects, imports, or I/O.

Only a literal call(name, arguments) can leave the interpreter; the caller owns authorization,
receipts and cancellation. Validate the entire program, including dead branches, before dispatch.
"""
from __future__ import annotations

import ast
import json
from collections.abc import Awaitable, Callable
from typing import Any

MAX_CALLS = 24
MAX_BYTES = 131_072
MAX_STEPS = 3000
APPROVAL_TOOL = 'skaz_mcp_call'
Dispatch = Callable[[str, dict[str, Any]], Awaitable[Any]]
_ALLOWED = (ast.Module, ast.Assign, ast.Name, ast.Store, ast.Load, ast.Return, ast.For, ast.If,
            ast.List, ast.Dict, ast.Constant, ast.Subscript, ast.Call, ast.Compare, ast.Eq, ast.NotEq,
            ast.In, ast.NotIn, ast.BinOp, ast.Add, ast.UnaryOp, ast.Not)


class ProgramError(ValueError):
    pass


def _size(value: Any) -> int:
    return len(json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode())


def _check(source: str) -> ast.Module:
    try:
        length = len(source.encode())
    except UnicodeEncodeError as error:
        raise ProgramError('The program must be valid UTF-8.') from error
    if not 0 < length <= 8192:
        raise ProgramError('The program must fit in 8192 bytes.')
    try:
        tree = ast.parse(source, mode='exec')
    except (SyntaxError, ValueError, RecursionError, OverflowError) as error:
        raise ProgramError('Invalid program syntax.') from error
    nodes = list(ast.walk(tree))
    if len(nodes) > 400 or not tree.body or not isinstance(tree.body[-1], ast.Return):
        raise ProgramError('Use at most 400 syntax nodes and finish with return.')
    for node in nodes:
        if not isinstance(node, _ALLOWED):
            raise ProgramError(f'Unsupported instruction: {type(node).__name__}.')
        if (isinstance(node, ast.Assign)
                and (len(node.targets) != 1 or not isinstance(node.targets[0], ast.Name))):
            raise ProgramError('Assign to one local name.')
        if isinstance(node, ast.For) and (not isinstance(node.target, ast.Name) or node.orelse):
            raise ProgramError('Only for name in list is supported.')
        if isinstance(node, ast.Name) and (not node.id.isascii() or node.id.startswith('_')):
            raise ProgramError('Use a plain local name.')
        if isinstance(node, ast.Constant):
            if type(node.value) not in (str, bool, int, type(None)):
                raise ProgramError('Only text, integers, booleans and None are allowed.')
            if isinstance(node.value, str):
                try:
                    node.value.encode()
                except UnicodeEncodeError as error:
                    raise ProgramError('Text constants must be valid UTF-8.') from error
        if isinstance(node, ast.Dict) and any(not isinstance(key, ast.Constant) or type(key.value) is not str
                                             for key in node.keys):
            raise ProgramError('Object keys must be literal strings.')
        if isinstance(node, ast.Call) and not (isinstance(node.func, ast.Name) and node.func.id == 'call'
                and not node.keywords and len(node.args) == 2 and isinstance(node.args[0], ast.Constant)
                and type(node.args[0].value) is str):
            raise ProgramError('Use call("operation_name", arguments).')
        if isinstance(node, ast.Compare) and len(node.ops) != 1:
            raise ProgramError('Use one comparison at a time.')
    return tree


def mentions_call(source: object, operation: str) -> bool:
    """For transport selection only. Inspect literal targets, including unexecuted branches."""
    if not isinstance(source, str):
        return False
    try:
        tree = _check(source)
    except ProgramError:
        return False
    return any(isinstance(node, ast.Call) and isinstance(node.args[0], ast.Constant)
               and node.args[0].value == operation for node in ast.walk(tree))


class _Return(Exception):
    def __init__(self, value: Any) -> None:
        self.value = value


async def evaluate(source: str, dispatch: Dispatch) -> Any:
    tree = _check(source)
    env: dict[str, Any] = {}
    steps = calls = 0

    def tick() -> None:
        nonlocal steps
        steps += 1
        if steps > MAX_STEPS:
            raise ProgramError('Program step limit reached.')

    def bound(value: Any) -> Any:
        if _size(value) > MAX_BYTES:
            raise ProgramError('Program data limit reached. Project fewer fields.')
        return value

    async def expr(node: ast.AST | None) -> Any:
        nonlocal calls
        tick()
        if node is None:
            return None
        if isinstance(node, ast.Constant):
            return node.value
        if isinstance(node, ast.Name):
            return env[node.id]
        if isinstance(node, ast.Dict):
            result: dict[str, Any] = {}
            for key, value in zip(node.keys, node.values, strict=True):
                assert isinstance(key, ast.Constant) and isinstance(key.value, str)
                result[key.value] = await expr(value)
                bound(result)
            return result
        if isinstance(node, ast.List):
            items: list[Any] = []
            for child in node.elts:
                items.append(await expr(child))
                bound(items)
            return items
        if isinstance(node, ast.Subscript):
            parent, index = await expr(node.value), await expr(node.slice)
            if type(parent) is dict and type(index) is str:
                return parent[index]
            if type(parent) is list and type(index) is int and 0 <= index < len(parent):
                return parent[index]
            raise ProgramError('Invalid JSON field or list index.')
        if isinstance(node, ast.Compare):
            a, b = await expr(node.left), await expr(node.comparators[0])
            if isinstance(node.ops[0], ast.Eq):
                return a == b
            if isinstance(node.ops[0], ast.NotEq):
                return a != b
            if not isinstance(b, (str, list, dict)):
                raise ProgramError('Membership needs a JSON collection.')
            return (a not in b) if isinstance(node.ops[0], ast.NotIn) else (a in b)
        if isinstance(node, ast.UnaryOp):
            return not await expr(node.operand)
        if isinstance(node, ast.BinOp):
            a, b = await expr(node.left), await expr(node.right)
            if type(a) is not type(b) or type(a) not in (int, str, list):
                raise ProgramError('Add two integers, strings or lists.')
            return bound(a + b)
        if isinstance(node, ast.Call):
            name, args = await expr(node.args[0]), await expr(node.args[1])
            if not isinstance(args, dict) or calls >= MAX_CALLS:
                raise ProgramError('Call requires object arguments and at most 24 operations.')
            calls += 1
            return bound(await dispatch(name, args))
        raise ProgramError('Expected a JSON expression.')

    async def body(statements: list[ast.stmt]) -> None:
        for statement in statements:
            tick()
            if isinstance(statement, ast.Return):
                raise _Return(await expr(statement.value))
            if isinstance(statement, ast.Assign):
                target = statement.targets[0]
                assert isinstance(target, ast.Name)
                env[target.id] = await expr(statement.value)
                bound(env)
            elif isinstance(statement, ast.If):
                await body(statement.body if await expr(statement.test) else statement.orelse)
            elif isinstance(statement, ast.For):
                values = await expr(statement.iter)
                if not isinstance(values, list) or len(values) > 128:
                    raise ProgramError('Iterate at most 128 JSON rows.')
                assert isinstance(statement.target, ast.Name)
                for item in values:
                    tick()
                    env[statement.target.id] = item
                    await body(statement.body)
            else:
                raise ProgramError('Expected assignment, for, if or return.')

    try:
        await body(tree.body)
    except _Return as returned:
        return returned.value
    except (KeyError, IndexError, TypeError, RecursionError, OverflowError) as error:
        raise ProgramError('Unknown value, missing field or invalid JSON operation.') from error
    raise ProgramError('The program returned no result.')
