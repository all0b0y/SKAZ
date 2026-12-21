import asyncio

import pytest

from skaz.knowledge.agents.calculation import calculate


@pytest.mark.asyncio
async def test_self_contained_program() -> None:
    code = """
from itertools import permutations
from collections import Counter
from decimal import Decimal
import math
from statistics import mean
from functools import reduce
values = [a + b for a,b in permutations(range(4),2)]
def score(xs):
    return sum(x*x for x in xs)
print(Counter(values)[3], math.isqrt(score([3,4])), mean(values))
print(reduce(lambda a,b:a*b,[2,3,4]))
Decimal('0.1') + Decimal('0.2')
"""
    result = await calculate(code)
    assert result == {"ok": True, "output": "4 5 3\n24\n0.3", "truncated": False}
    assert (await calculate("values"))["ok"] is False
    assert await calculate(code) == result


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "code",
    [
        "import os",
        "import datetime",
        "import random",
        "import socket",
        "import pathlib",
        "from math import __dict__",
        "from .json import loads",
        "import json, pathlib",
        "from subprocess import run",
        "open('unused')",
        "input()",
        "__import__('time')",
        "exec('1')",
        "type(math).__dict__",
        "2 / 0",
        "for x in :",
        "",
        "pass",
        "1" * 12001,
    ],
)
async def test_invalid_or_unsupported(code: str) -> None:
    response = await calculate(code)
    assert not response["ok"] and response["error"] and not response["output"]


@pytest.mark.asyncio
async def test_limits_and_recovery() -> None:
    for program in ("while True: pass", "x = [0] * 100000000", "def f(): return f()\nf()"):
        failure = await asyncio.wait_for(calculate(program), 6)
        assert not failure["ok"] and failure["error"]
    result = await calculate("print('é' * 10000)")
    assert result["truncated"] and 8100 < len(str(result["output"]).encode()) <= 8192
    assert (await calculate("2**80"))["output"] == str(2**80)


@pytest.mark.asyncio
async def test_no_cross_call_state_or_failed_partial_results() -> None:
    outputs = await asyncio.gather(*(calculate(f"x={n}; print(x)") for n in range(4)))
    assert [i["output"] for i in outputs] == ["0", "1", "2", "3"]
    assert (await calculate("print(666); 2/0"))["output"] == ""


@pytest.mark.asyncio
@pytest.mark.parametrize("code", ["int('CALC_EXAMPLE')", "assert False, 'CALC_EXAMPLE'", "CALC_EXAMPLE"])
async def test_errors_do_not_echo_program_data(code: str) -> None:
    response = await calculate(code)
    assert not response["ok"] and "CALC_EXAMPLE" not in str(response)


def test_limits_concurrent_workers_even_after_event_loop_recreation() -> None:
    async def batch() -> None:
        results = await asyncio.gather(*(calculate(str(n)) for n in range(4)))
        assert [r["output"] for r in results] == ["0", "1", "2", "3"]

    asyncio.run(batch())
    asyncio.run(batch())


@pytest.mark.asyncio
async def test_search_and_verify_candidate_in_same_isolated_program() -> None:
    program = """
from itertools import permutations
def valid(order):
    return all(abs(a-b) > 1 for a, b in zip(order, order[1:]))
for answer in permutations(range(4)):
    if valid(answer):
        break
answer
"""
    checks = [
        "sorted(answer) == list(range(4))",
        "all(\n  abs(answer[i] - answer[i+1]) > 1\n  for i in range(3)\n)",
    ]
    result = await calculate(program, checks=checks)
    assert result == {"ok": True, "output": "(1, 3, 0, 2)", "truncated": False, "checks_passed": 2}
    failed = await calculate(program, checks=[*checks, "answer[0] == 2", "1/0"])
    assert failed == {
        "ok": False, "error": "The assertion was false.", "output": "", "truncated": False, "failed_check": 3,
    }
    assert not (await calculate("answer"))["ok"]


@pytest.mark.asyncio
async def test_large_search_stops_at_first_match_and_explains_eager_expressions() -> None:
    assert (await calculate("from itertools import *\nlist(permutations('AB'))"))["output"] == (
        "[('A', 'B'), ('B', 'A')]"
    )
    attempt = await calculate("next(x for x in range(5) if x > 2)")
    assert not attempt["ok"] and attempt["line"] == 1 and "break" in str(attempt["error"])
    assert "next(iter(" in str(attempt["error"])
    assert (await calculate("next(iter([7, 8]), 0)"))["output"] == "7"
    program = """
from itertools import product
for row in product("AB", repeat=32):
    if row[-2] == 'B':
        break
row.count('B')
"""
    assert await calculate(program, checks=["row[-2:] == ('B','A')"]) == {
        "ok": True, "output": "1", "truncated": False, "checks_passed": 1,
    }


@pytest.mark.asyncio
async def test_structured_text_data_and_lookup_in_worker() -> None:
    code = r"""
import csv, json, re
from bisect import bisect_left
from unicodedata import normalize
rows = csv.DictReader(['name,quantity', '"кафе, 1",2 kg', '"кафе, 2",13 kg'])
data = {row["name"]: int(re.findall("[0-9]+", row["quantity"])[0]) for row in rows}
values = sorted(data.values())
json.dumps(values)
"""
    checks = [
        'json.loads(json.dumps(data))["кафе, 1"] == 2',
        "bisect_left(values, 10) == 1",
        r'normalize("NFC", "e\u0301") == "é"',
    ]
    result = await calculate(code, checks=checks)
    assert result == {"ok": True, "output": "[2, 13]", "truncated": False, "checks_passed": 3}


@pytest.mark.asyncio
async def test_program_only_reports_checks_that_ran() -> None:
    assert await calculate("x = [1, 2]\nassert sum(x) == 3") == {
        "ok": True, "output": "Assertion passed.", "truncated": False,
    }
    assert not (await calculate("if False:\n    assert False"))["ok"]
    assert not (await calculate("def unused():\n    assert True"))["ok"]
    assert await calculate("x = 3", checks=["x > 2"]) == {
        "ok": True, "output": "All checks passed.", "truncated": False, "checks_passed": 1,
    }
    assert (await calculate("x = 3", checks=["x > 1 # comment"]))["checks_passed"] == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("check", ["1", "[False]", "(True, False)", "(x for x in [False])", "None"])
async def test_checks_must_return_actual_true(check: str) -> None:
    failure = await calculate('print("PRIVATE_CALCULATION_MARKER")', checks=[check])
    assert not failure["ok"] and failure["failed_check"] == 1 and not failure["output"]
    assert "PRIVATE_CALCULATION_MARKER" not in str(failure)


@pytest.mark.asyncio
async def test_code_diagnostics_use_original_line_numbers_and_never_source_text() -> None:
    for code, line in [
        ("x=1\n\nassert x == 8, 'PRIVATE'", 3),
        ("x=1\r\nassert False, 'PRIVATE'", 2),
        ("data = {}\ndata['PRIVATE']", 2),
        ("def f():\n    return 3/0\nf()", 2),
        ("'PRIVATE'\nif ==", 2),
        ("print('PRIVATE')\nimport os", 2),
    ]:
        failed = await calculate(code)
        assert failed["line"] == line and not failed["ok"] and not failed["output"]
        assert "PRIVATE" not in str(failed) and "failed_check" not in failed
    failed = await calculate("def f():\n    return 3/0", checks=["True", "f() == 1"])
    assert failed["line"] == 2 and failed["failed_check"] == 2 and not failed["output"]
    failed = await calculate("assert False", checks=["True"])
    assert failed["line"] == 1 and "failed_check" not in failed and not failed["output"]
    failed = await calculate("4 + 5\n\n# final comment\n\n", checks=["False"])
    assert "line" not in failed and failed["failed_check"] == 1 and not failed["output"]


@pytest.mark.asyncio
@pytest.mark.parametrize("check", [
    "import os", "open('PRIVATE')", "__import__('os')", "eval('1+1')", "data.__class__",
    "getattr(data, '__class__')", "True\nprint('PRIVATE')", "True); print('PRIVATE') #", " ",
    "(x := True)", "True" * 130,
])
async def test_check_uses_same_validation_and_is_only_an_expression(check: str) -> None:
    failed = await calculate("data = 1", checks=["True", check])
    assert not failed["ok"] and failed["failed_check"] == 2 and "PRIVATE" not in str(failed)
    assert "checks_passed" not in failed and failed["output"] == ""


@pytest.mark.asyncio
async def test_checks_enforce_a_shared_budget_and_recover() -> None:
    for code, checks in [("1", ["True"] * 17), ("1" + " " * 11999, ["True"])]:
        failure = await calculate(code, checks=checks)
        assert not failure["ok"] and failure["error"]
    failed = await calculate("x=3", checks=["len([1] * 100000000) > 0"])
    assert not failed["ok"] and not failed["output"]
    assert (await calculate("3+4", checks=["True"] * 16))["checks_passed"] == 16


@pytest.mark.parametrize("stmt", ["yield 3", "yield from [3]"])
async def test_generator_functions_have_actionable_diagnostics(stmt: str) -> None:
    result = await calculate(f"def choices():\n    {stmt}\nlist(choices())")
    assert result["ok"] is False and result["line"] == 2 and result["output"] == ""
    assert "return a list" in str(result["error"])
