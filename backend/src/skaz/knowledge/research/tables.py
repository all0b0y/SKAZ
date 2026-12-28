"""Reproducible price statistics on comparable rows of local delimited tables.

The input is data, never calculator code. Refuse to combine incompatible units, conflicting
rows for the same object or undecidable filters. A complete scan of hits says nothing about
the coverage of the population outside those hits.
"""

from __future__ import annotations

import csv
import operator
import re
from dataclasses import dataclass
from decimal import ROUND_CEILING, ROUND_HALF_UP, Decimal
from typing import Any

from ..agents.calculation import calculate
from ..agents.calculation_program import MAX_SOURCE
from .collect import Evidence
from .intent import ResearchPlan, tokens

_COLUMNS = {
    "id": r"^(код|номер|id|идентификатор|объект|name|название)\b",
    "amount": r"^(цена|сумма|стоимость|тариф|price|fee|cost|amount|rate)\b",
    "place": r"^(город|регион|city|location)\b",
    "currency": r"^(валюта|currency)\b",
    "period": r"^(месяц|период|год|month|period|year)\b",
    "minutes": r"^(минуты|минут|minutes|длительность)\b",
    "kind": r"^(вид|категория|тип|type|kind)\b",
}
_MONTHS = (
    "январ",
    "феврал",
    "март",
    "апрел",
    "мая",
    "июн",
    "июл",
    "август",
    "сентябр",
    "октябр",
    "ноябр",
    "декабр",
)
_AMOUNT = re.compile(r"\d{1,12}(?:[.,]\d{1,2})?")
_PERCENT = re.compile(r"(?<![\d.,])(\d{1,3}(?:[.,]\d{1,2})?)\s*%")
_RANK = r"(?:процентил\w*|перцентил\w*|percentiles?)"
_PERCENTILE = re.compile(
    rf"(?<![\w.,+\-−])(\d{{1,3}}(?:[.,]\d{{1,8}})?)(?:-?(?:й|ый|ой|го|st|nd|rd|th))?\s*{_RANK}\b"
)
_CUTOFF = re.compile(
    r"\b(не дороже|дешевле|дороже|не дешевле|меньше|больше|ровно)\s+(?:за\s*)?"
    r"\$?(\d{1,12}(?:[.,]\d{1,2})?)(?![\d%]|[.,]\d)"
)
_COMPARE = {
    "не дороже": "<=",
    "не дешевле": ">=",
    "дороже": ">",
    "дешевле": "<",
    "меньше": "<",
    "больше": ">",
    "ровно": "==",
}
_OPERATORS = {"<=": operator.le, ">=": operator.ge, "<": operator.lt, ">": operator.gt, "==": operator.eq}


@dataclass(frozen=True)
class Row:
    code: str
    cents: int | None
    ref: str
    fields: dict[str, str]


@dataclass(frozen=True)
class Result:
    count: int
    omitted: int
    excluded: int
    duplicates: int
    unit: str
    method: str
    value: str
    boundary: str
    refs: tuple[str, ...]
    numbers: tuple[int, ...]
    take: int
    statistic: str
    comparisons: tuple[tuple[str, int], ...] = ()
    conditions: tuple[tuple[str, str], ...] = ()
    members: tuple[str, ...] = ()
    percentile: Decimal = Decimal(0)
    ties: str = ""

    def facts(self) -> dict[str, Any]:
        return {
            "objects": self.count,
            "missing": self.omitted,
            "incompatible": self.excluded,
            "duplicates": self.duplicates,
            "currency": self.unit,
            "method": self.method,
            "result": self.value,
            "group_size": self.take,
            "cutoff": self.boundary,
            "support": self.refs,
            "observed_only": True,
            "conditions": dict(self.conditions),
            "statistic": self.statistic,
            "members": self.members[:40],
            "ties": self.ties,
            "targets": [f"{op} {_money(Decimal(cents))}" for op, cents in self.comparisons],
        }


def _parse(evidence: Evidence) -> list[Row]:
    rows: list[Row] = []
    columns: dict[int, str] = {}
    source = ""
    delimiter = ""
    for p in evidence.passages:
        if p.source != source:
            source = p.source
            columns = {}
            delimiter = ""
        for line in p.text.splitlines():
            sep = next((c for c in ("|", "\t", ";", ",") if c in line), None)
            if not sep:
                continue
            values = [s.strip() for s in next(csv.reader([line.strip().strip("|")], delimiter=sep))]
            header = {
                i: key
                for i, v in enumerate(values)
                for key, rx in _COLUMNS.items()
                if re.match(rx, v.casefold())
            }
            if "amount" in header.values() and "id" in header.values():
                if len(set(header.values())) != len(header):
                    return []
                columns = header
                delimiter = sep
                continue
            if sep != delimiter or not columns or all(re.fullmatch("[- :]+", s) for s in values):
                continue
            if len(values) <= max(columns):
                return []
            data = {key: values[i] for i, key in columns.items()}
            code = data.pop("id")
            if not code:
                return []
            amount = re.sub(r"[\s\u00a0]", "", data.pop("amount"))
            cents = int(Decimal(amount.replace(",", ".")) * 100) if _AMOUNT.fullmatch(amount) else None
            rows.append(Row(code, cents, p.ref, data))
    return rows


# Account for the whole request. Matching only the values present in the table
# silently loses a second, absent condition (or an entire missing column).
_CALCULATION = re.compile(
    r"\b(?:како[йев]|каков[аы]?|какая|какого|чему|рав[её]н|равна|сколько|сравни|"
    r"посчитай|рассчитай|найди|определи|покажи|вычисли|число|количество|составляет|"
    r"средн(?:яя|ий|ее|юю|его|ей)|цен[аыуе]|стоимост[ьи]|тариф(?:а|ы|ов|у)?|сумм[аыу]|"
    r"для|в|во|из|за|по|на|с|и|к|у|только|таблиц[еыау]|данным|записей|"
    r"верхн\w*|самых|дорогих|начина\w*|порог[ау]?|включая|все[х]?|равн[ыае]+|"
    r"метод\w*|линейн\w*|интерполяци\w*|ближайш\w*|ранг[ау]?|"
    r"what|is|the|calculate|find|average|prices?|costs?|rates?|fees?|of|for|in|on|at|and|"
    r"with|by|table|data|top|highest|most|expensive|linear|interpolation|nearest|rank|include|ties)\b"
)
_YEAR = re.compile(r"\b(?:19|20)\d{2}\b")
_DURATION = re.compile(
    r"\b(?:(\d{1,4}|один|одну|one)\s*)?(минут(?:а|ы|у|е|ах)?|minutes?|час(?:а|у|ов|е|ах)?|hours?)\b"
)
_UNITS = {"usd": r"\b(?:usd|доллар\w*|dollars?)\b|\$", "rub": r"\b(?:rub|рубл\w*|руб)\b|₽",
          "eur": r"\b(?:eur|евро|euros?)\b|€"}


def _forms(value: str) -> str:
    """Whole names with common Russian case endings, never an arbitrary prefix."""
    words = []
    for token in value.split():
        exact = re.escape(token)
        if re.fullmatch("[а-яё]{3,}", token):
            if token.endswith(("ый", "ий", "ая", "ое")):
                exact = token[:-2] + r"(?:ый|ий|ая|ое|ого|ой|ом|ую|ые|ых|ему|его|ем)"
            elif token.endswith(("а", "я", "ь", "й")):
                exact = token[:-1] + r"[аяьйеиыую]"
            else:
                exact += r"(?:а|е|у|ом)?"
        words.append(exact)
    return r"(?<!\w)" + r"\s+".join(words) + r"(?!\w)"


def _filter(rows: list[Row], question: str, titles: set[str]) -> dict[str, set[str]] | None:
    if len({tuple(sorted(r.fields)) for r in rows}) != 1:
        return None
    keep: dict[str, set[str]] = {}
    fields = rows[0].fields
    # A monetary cutoff still constrains the currency of the selected rows.
    rest = _CUTOFF.sub(lambda m: " $ " if "$" in m[0] else " ", question)
    rest = _PERCENTILE.sub(" ", _PERCENT.sub(" ", rest))
    if _YEAR.search(rest) and "period" not in fields:
        return None
    for field in fields:
        values = {r.fields[field].casefold() for r in rows}
        chosen: set[str] = set()
        if field == "period":
            years = set(_YEAR.findall(rest))
            months = {i for i, m in enumerate(_MONTHS, 1) if re.search(rf"\b{m}\w*\b", rest)}
            if len(years) > 1 or len(months) > 1 or (months and not years):
                return None
            if years:
                year = years.pop()
                chosen = {v for v in values if re.fullmatch(year + r"(?:-\d\d)?", v)
                          and (not months or v.endswith(f"-{next(iter(months)):02}"))}
                rest = _YEAR.sub(" ", rest)
                rest = re.sub(r"\b(?:год[ау]?|г|year)\b", " ", rest)
                if months:
                    rest = re.sub(rf"\b{_MONTHS[months.pop()-1]}\w*\b", " ", rest)
                if not chosen:
                    return None
        elif field == "minutes":
            for duration in _DURATION.finditer(rest):
                n = int(duration[1]) if duration[1] and duration[1].isdecimal() else 1
                chosen.add(str(n * (60 if duration[2].startswith(("час", "hour")) else 1)))
            rest = _DURATION.sub(" ", rest)
        else:
            if field == "currency":
                for unit, pattern in _UNITS.items():
                    if re.search(pattern, rest):
                        chosen.add(unit)
                        rest = re.sub(pattern, " ", rest)
            for v in sorted(values - {""}, key=len, reverse=True):
                pattern = _forms(v)
                if re.search(pattern, rest):
                    chosen.add(v)
                    rest = re.sub(pattern, " ", rest)
        if len(chosen) > 1 or not chosen <= values:
            return None
        if chosen:
            keep[field] = chosen
    if "place" in keep:
        rest = re.sub(r"\b(?:город[ае]?|г|city)\b", " ", rest)
    if "kind" in keep:
        rest = re.sub(r"\b(?:вида?|тип[ау]?|категори[ия]|kind|type)\b", " ", rest)
    # A named subject may follow the metric in a single, identically titled data set.
    if len(titles) == 1 and "place" not in fields and "kind" not in fields:
        title = next(iter(titles)).casefold()
        rest = re.sub(r"\b(?:цен[аыуе]|стоимост[ьи])\s+([^\W\d_]+)\b",
                      lambda m: " " if m[1] in tokens(title) else m[0], rest)
    # A quoted name may itself mean "average". After matching a known dimension,
    # only spaces should remain between its quotes.
    if any(re.search(r"\w", name) for name in re.findall(r"""[«“"']([^»”"']+)[»”"']""", rest)):
        return None
    # A plural noun can designate the objects being counted. An adjective (e.g.
    # a missing category), a number, or a second qualifier cannot be dropped this way.
    if "kind" not in fields:
        rest = re.sub(r"\b(?:дорогих|сколько)\s+[а-яё]+(?:ий|ов)\b", " ", rest)
    if re.search(r"[\w%$€₽+\-−]", _CALCULATION.sub(" ", rest)):
        return None
    return keep


def _money(cents: Decimal) -> str:
    return (
        format((cents / 100).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP), "f").rstrip("0").rstrip(".")
    )


def survey(task: ResearchPlan, evidence: Evidence) -> Result | None:
    q = task.question.casefold()
    if not task.exhaustive or evidence.partial or evidence.failed:
        return None
    pct = _PERCENT.search(q)
    rank = _PERCENTILE.search(q)
    if re.search(_RANK, q) and (not rank or len(re.findall(_RANK, q)) != 1):
        return None
    if rank and re.search(r"средн|average|\bmean\b", q):
        return None
    if (pct and rank) or len(_PERCENT.findall(q)) > 1 or re.search(r"медиан|median", q):
        return None
    if not (pct or rank or re.search(r"средн|average|дешевле|дороже|ровно", q)):
        return None
    rows = _parse(evidence)
    dimensions = q
    if (
        "тариф" in q
        and not re.search(r"минут|день|недел|месячн|час", q)
        and any(re.search(r"тариф[^.\n]{0,60}за (?:один |1 )?час\b", p.text, re.I) for p in evidence.passages)
    ):
        dimensions += " за час"
    if not rows or (filters := _filter(rows, dimensions, {p.title for p in evidence.passages})) is None:
        return None
    comparable = [
        r for r in rows if all(r.fields[f].casefold() in accepted for f, accepted in filters.items())
    ]
    if not comparable:
        return None
    # A majority is not a currency declaration. Resolve a mixed export only when exactly
    # one disjoint group matches the source's stated population, regardless of prices.
    if "currency" in comparable[0].fields and "currency" not in filters:
        groups: dict[str, set[str]] = {}
        for row in comparable:
            groups.setdefault(row.fields["currency"].casefold(), set()).add(row.code)
        if len(groups) > 1:
            populations = {
                int(n)
                for part in evidence.passages
                for n in re.findall(
                    r"\b(?:зарегистрировано|зарегистрированы)\s+(\d{1,8})\s+действующ", part.text, re.I
                )
            }
            matches = [unit for unit, codes in groups.items() if populations == {len(codes)}]
            if len(matches) != 1 or not matches[0]:
                return None
            main = matches[0]
            if any(not groups[main].isdisjoint(codes) for unit, codes in groups.items() if unit != main):
                return None
            comparable = [r for r in comparable if r.fields["currency"].casefold() == main]
    for field in comparable[0].fields:
        if len({r.fields[field].casefold() for r in comparable}) != 1:
            return None
    unique: dict[str, Row] = {}
    for r in comparable:
        if r.code in unique and r.cents != unique[r.code].cents:
            return None
        unique[r.code] = r
    pairs = sorted(
        ((r.cents, r.code, r.ref) for r in unique.values() if r.cents is not None),
        key=lambda x: (-x[0], x[1]),
    )
    if not pairs:
        return None
    numbers = tuple(n for n, _, _ in pairs)
    unit = comparable[0].fields.get("currency", "")
    conditions = tuple(comparable[0].fields.items())
    picks = tuple((_COMPARE[m[1]], int(Decimal(m[2].replace(",", ".")) * 100)) for m in _CUTOFF.finditer(q))
    if picks:
        if pct or rank or not re.search(r"сколько|число|количество", q) or len(picks) > 8:
            return None
        if len(picks) > 1 and not all(op == "==" for op, _ in picks):
            return None
        counts = ", ".join(str(sum(_OPERATORS[op](n, c) for n in numbers)) for op, c in picks)
        return Result(
            len(unique),
            len(unique) - len(pairs),
            len(rows) - len(comparable),
            len(comparable) - len(unique),
            unit,
            "count of distinct identifiers per comparison",
            counts,
            "",
            tuple(dict.fromkeys(p[2] for p in pairs))[:12],
            numbers,
            len(pairs),
            "count",
            picks,
            conditions,
        )
    where = pct or rank
    fraction = Decimal(where[1].replace(",", ".")) if where else Decimal(100)
    if pct and not re.search(r"дорог|верхн|top|highest", q):
        return None
    if fraction <= 0 or fraction > 100 or re.search(r"нижн|дешев|lowest|минимальн\w* цен", q):
        return None
    take = int((fraction * len(pairs) / 100).to_integral_value(rounding=ROUND_CEILING))
    ties = ""
    if rank and re.search("линейн.+интерпол|linear interpolation", q):
        position = (len(pairs) - 1) * fraction / 100
        lower = int(position)
        weight = position - lower
        take = lower + 1
        ascending = pairs[::-1]
        members = ascending[lower : lower + 2] if weight else ascending[lower : lower + 1]
        value = _money(members[0][0] * (1 - weight) + members[-1][0] * weight)
        method = f"linear interpolation at 1+(N-1)*{fraction}/100 in ascending order"
        statistic = "linear"
    elif rank:
        if "интерпол" in q or "interpol" in q:
            return None
        members = [pairs[-take]]
        method = f"nearest rank, position {take} ascending"
        statistic = "rank"
        value = _money(Decimal(members[0][0]))
    else:
        members = pairs[:take]
        if take < len(pairs) and pairs[take][0] == members[-1][0]:
            ties = "identifier"
        if re.search(r"все[х]? равн|включая равн|include ties", q):
            members = [p for p in pairs if p[0] >= members[-1][0]]
            if len(members) > take:
                ties = "all"
            take = len(members)
        method = f"descending, group size ceil(N * {fraction} / 100)"
        if ties:
            method += ", include all ties" if ties == "all" else ", ties by identifier"
        # «Включая равные порогу» specifies membership, not the statistic itself.
        metric = re.sub(r"(?:все[х]?|включая)\s+равн\w*\s+порогу\b", "", q)
        statistic = "cutoff" if re.search(r"начина|порог|нижняя граница|cutoff", metric) else "mean"
        value = _money(
            Decimal(members[-1][0])
            if statistic == "cutoff"
            else Decimal(sum(row[0] for row in members)) / len(members)
        )
    return Result(
        len(unique),
        len(unique) - len(pairs),
        len(rows) - len(comparable),
        len(comparable) - len(unique),
        unit,
        method,
        value,
        _money(Decimal(members[-1][0])),
        tuple(dict.fromkeys(p[2] for p in members))[:12],
        numbers,
        take,
        statistic,
        conditions=conditions,
        members=tuple(row[1][:80] for row in members),
        percentile=fraction if rank else Decimal(0),
        ties=ties,
    )


async def verify(result: Result) -> bool:
    """Re-evaluate in the existing isolated calculator. Only integer literals cross this boundary."""
    if not result.numbers or not 0 < result.take <= len(result.numbers):
        return False
    source = f"data = sorted({list(reversed(result.numbers))!r})\nk = {result.take}\n"
    if result.statistic == "count":
        if not result.comparisons or any(op not in _OPERATORS for op, _ in result.comparisons):
            return False
        for op, threshold in result.comparisons:
            source += f"print(len([x for x in data if x {op} {threshold}]))\n"
        expected = result.value.replace(", ", "\n")
    else:
        expected = str(int(Decimal(result.value) * 100))
        if result.statistic in {"linear", "rank"}:
            if not 0 < result.percentile <= 100:
                return False
            numerator, denominator = result.percentile.as_integer_ratio()
            source += f"p = {numerator}\nd = {100 * denominator}\n"
            if result.statistic == "linear":
                source += "pos = (len(data)-1)*p\ni = pos//d\na = data[i]\nb = data[min(i+1,len(data)-1)]\n"
                source += "print(a + (2*(b-a)*(pos%d)+d)//(2*d))"
            else:
                source += "print(data[(len(data)*p-1)//d])"
        elif result.statistic == "cutoff":
            source += "print(data[-k])"
        elif result.statistic == "mean":
            source += "print((2 * sum(data[-k:]) + k) // (2 * k))"
        else:
            return False
    if len(source) > MAX_SOURCE:
        return False
    try:
        checked = await calculate(source)
    except (OSError, RuntimeError, TimeoutError):
        return False
    return checked.get("ok") is True and not checked.get("truncated") and checked.get("output") == expected
