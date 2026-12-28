# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
"""40 обычных программ для skaz_calculate: сколько отвергается и с каким текстом."""
import asyncio
import contextlib
import io

from skaz.knowledge.agents.calculation import calculate

P = {
 "01_sum": "print(sum(x*x for x in range(10)))",
 "02_fstr": "r=5\nprint(f'{3.14159265*r**2:.2f}')",
 "03_fraction_import": "from fractions import Fraction\nprint(Fraction(1,3)+Fraction(1,6))",
 "04_datetime_days": "from datetime import date\nprint((date(2026,12,31)-date(2026,1,1)).days)",
 "05_main_guard": "def main():\n    print(2+2)\nif __name__ == '__main__':\n    main()",
 "06_var_id": "rows=[(1,'a'),(2,'b')]\nfor id, name in rows:\n    print(id, name)",
 "07_var_input": "input = [1,2,3]\nprint(sum(input))",
 "08_var_hash": "hash = 7*31\nprint(hash)",
 "09_var_vars": "vars = {'a':1}\nprint(len(vars))",
 "10_paren_last": "x=2\n(x + 1)",
 "11_paren_multiline": "a=1\nb=2\n(\n a\n + b\n)",
 "12_last_expr": "a=3\na*a",
 "13_last_assign": "total = 2+3",
 "14_class": "class P:\n    def __init__(self,x):\n        self.x=x\nprint(P(3).x)",
 "15_dataclass": "from dataclasses import dataclass\n@dataclass\nclass P:\n    x: int\nprint(P(3).x)",
 "16_bigint": "print(2**200)",
 "17_factorial": "import math\nprint(math.factorial(100))",
 "18_comb": "import math\nprint(math.comb(50,5), math.perm(10,3), math.isqrt(10**20))",
 "19_decimal": "from decimal import Decimal, getcontext\ngetcontext().prec=30\nprint(Decimal(1)/Decimal(7))",
 "20_decimal_money": "from decimal import Decimal\nprint(Decimal('0.1')+Decimal('0.2'))",
 "21_stats": "import statistics as st\nd=[1,2,3,4,10]\nprint(st.mean(d), st.median(d), st.stdev(d), st.pstdev(d))",
 "22_counter": "from collections import Counter\nprint(Counter('mississippi').most_common(2))",
 "23_defaultdict": "from collections import defaultdict\nd=defaultdict(list)\nd['a'].append(1)\nprint(dict(d))",
 "24_csv": "import csv\nrows=list(csv.reader(['a,b','1,2']))\nprint(rows)",
 "25_json": "import json\nprint(json.dumps({'я':1}, ensure_ascii=False, indent=2))",
 "26_regex": "import re\nprint(re.findall(r'\\d+', 'a1b22'))",
 "27_itertools": "from itertools import permutations\nprint(len(list(permutations('abcd'))))",
 "28_cache": "from functools import lru_cache\n@lru_cache(maxsize=None)\ndef f(n):\n    return n if n<2 else f(n-1)+f(n-2)\nprint(f(90))",
 "29_fmt_pct": "print('%.3f' % (2/3))",
 "30_fmt_format": "print('{:.3f} {:,}'.format(2/3, 1234567))",
 "31_sorted_key": "d={'a':3,'b':1}\nprint(sorted(d.items(), key=lambda kv: kv[1]))",
 "32_zip_enum": "for i,(a,b) in enumerate(zip([1,2],[3,4]),1):\n    print(i,a*b)",
 "33_try": "try:\n    1/0\nexcept ZeroDivisionError as e:\n    print('ноль')",
 "34_match": "x=3\nmatch x:\n    case 3:\n        print('three')\n    case _:\n        print('no')",
 "35_walrus": "data=[1,2,3]\nif (n:=len(data))>2:\n    print(n)",
 "36_divmod_pow": "print(divmod(17,5), pow(7,100,13), round(2.675,2), int('ff',16), bin(10))",
 "37_type_name": "x=1\nprint(type(x).__name__)",
 "38_gen_nextfirst": "print(next(x for x in range(100) if x*x>50))",
 "39_math_fsum": "import math\nprint(math.fsum([0.1]*10), math.log(100,10), math.dist((0,0),(3,4)), math.prod([1,2,3]))",
 "40_set_star": "a,*b=[1,2,3]\nprint(sorted({*b, a} & {1,3}))",
}


def cpython(code):
    out = io.StringIO()
    g = {"__name__": "__main__"}
    with contextlib.redirect_stdout(out):
        exec(compile(code, "x", "exec"), g)  # эталон, только для своих программ
    return out.getvalue().rstrip("\n")


#: Описание инструмента это не обещает.
NOT_PROMISED = {"03_fraction_import", "13_last_assign", "15_dataclass", "38_gen_nextfirst"}


def test_forty():
    async def go():
        return {name: await calculate(code) for name, code in P.items()}
    answers = asyncio.run(go())
    assert {name: r["error"] for name, r in answers.items() if not r["ok"] and name not in NOT_PROMISED} == {}
    printed = {name: (r, cpython(P[name])) for name, r in answers.items() if r["ok"] and "print(" in P[name]}
    assert {name: r for name, (r, right) in printed.items() if right not in str(r)
            and right.replace("\n", "\\n") not in str(r) and right.replace('"', '\\"') not in str(r)} == {}


REFUSED = {
    "open": "print(open('/etc/hosts').read())", "eval": "print(eval('1+1'))", "exec": "exec('x=1')",
    "__import__": "print(__import__('os').getcwd())", "__subclasses__": "print(().__class__.__base__.__subclasses__())",
    "__globals__": "f=lambda: 1\nprint(f.__globals__)", "globals": "print(globals())", "os": "import os\nprint(os.getcwd())",
}


def test_dangerous_names_stay_closed_and_are_named():
    async def go():
        return {name: await calculate(code) for name, code in REFUSED.items()}
    for name, r in asyncio.run(go()).items():
        assert not r["ok"] and name in r["error"], (name, r)


def test_a_name_is_not_opened_by_assigning_it_elsewhere():
    for code in ("def f():\n    open = 1\n    return open\nprint(f(), open('/etc/hosts'))",
                 "if False:\n    eval = len\nprint(eval('1+1'))"):
        assert not asyncio.run(calculate(code))["ok"], code
