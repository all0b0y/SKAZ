"""Programs only transform JSON and dispatch explicitly granted operations."""
from __future__ import annotations

from typing import Any

import pytest

from skaz.knowledge.mcp.program import MAX_CALLS, ProgramError, evaluate


async def test_pages_projection_and_revocation() -> None:
    seen: list[tuple[str, dict[str, Any]]] = []

    async def dispatch(name: str, args: dict[str, Any]) -> Any:
        seen.append((name, args))
        if name == 'page':
            return {'next': 'second', 'rows': [{'id': 'outside'}, {'id': 'allowed'}]}
        return {'quote': 'allowed words', 'raw': 'not part of the projection'}

    source = '''first = call("page", {})
second = call("page", {"cursor": first["next"]})
quotes = []
for row in second["rows"]:
    if row["id"] == "allowed":
        quote = call("fragment", {"id": row["id"]})
        quotes = quotes + [quote["quote"]]
return quotes'''
    assert await evaluate(source, dispatch) == ['allowed words']
    assert seen == [('page', {}), ('page', {'cursor': 'second'}), ('fragment', {'id': 'allowed'})]

    async def revoked(name: str, args: dict[str, Any]) -> Any:
        if seen:
            seen.clear()
            return {'next': 'second'}
        raise ProgramError('Access revoked')

    with pytest.raises(ProgramError, match='revoked'):
        await evaluate(source, revoked)


@pytest.mark.parametrize('bad', ['return open("file")', 'import os', 'return (1).__class__',
                                 'while True: pass', 'return [0] * 1000000000', 'return call(x, {})',
                                 'return "\ud800"', r'return "\ud800"'])
async def test_rejects_entire_unrecognized_program_before_any_operation(bad: str) -> None:
    async def never(name: str, args: dict[str, Any]) -> Any:
        raise AssertionError('No operation is permitted before the whole program is validated')

    with pytest.raises(ProgramError):
        await evaluate('a = call("read", {})\n' + bad, never)


async def test_nested_reads_cannot_exceed_the_program_operation_budget() -> None:
    reads = 0

    async def dispatch(name: str, args: dict[str, Any]) -> int:
        nonlocal reads
        assert name == 'fragment' and args == {'seg': 1}
        reads += 1
        return reads

    source = f'''for seg in {[1] * (MAX_CALLS + 1)}:
    value = call("fragment", {{"seg":seg}})
return value'''
    with pytest.raises(ProgramError, match='at most 24 operations'):
        await evaluate(source, dispatch)
    assert reads == MAX_CALLS
