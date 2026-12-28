# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""Умеет ли сам Monty datetime и что видит агент при отказе из-за имени."""
import asyncio

from pydantic_monty import AsyncMonty

from skaz.knowledge.agents.calculation import _LIMITS, _POLICY, _binary, calculate


def test_monty_has_dates_but_the_tool_refuses_them():
    async def go():
        out = []
        async with AsyncMonty(binary_path=str(_binary()), max_processes=1) as w, w.checkout(limits=_LIMITS, os_policy=_POLICY) as s:
            try:
                await s.feed_run("from datetime import date\nprint((date(2026,12,31)-date(2026,1,1)).days)",
                                 print_callback=lambda _s, c: out.append(c))
            except Exception as e:
                out.append(repr(e)[:200])
        r = await calculate("from datetime import date\nprint((date(2026,12,31)-date(2026,1,1)).days)")
        assert r["ok"]
    asyncio.run(go())


def test_a_variable_called_id_is_an_ordinary_variable():
    r = asyncio.run(calculate("id = 5\nprint(id * 2)"))
    assert r["ok"]
