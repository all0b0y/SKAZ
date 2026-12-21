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
_PERCENTILE = re.compile(r"(\d{1,3})(?:-?[йыiтh]+)?\s*(?:процентил|перцентил|percentile)")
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
_KIND = re.compile(r"(?:обычн\w*|стандартн\w*|базов\w*|standard|regular)(?: тариф| price)?$")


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
    percentile: int = 0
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


def _filter(rows: list[Row], question: str) -> dict[str, set[str]] | None:
    """Resolve dimensions, never using an amount to choose the dataset."""
    if len({tuple(sorted(r.fields)) for r in rows}) != 1:
        return None
    keep: dict[str, set[str]] = {}
    for field in rows[0].fields:
        values = {r.fields[field].casefold() for r in rows}
        chosen = {v for v in values if v and v in question}
        if field == "place":
            chosen = {
                v
                for v in values
                if any(
                    w.startswith(v.rstrip("аяийеь")) for w in tokens(question) if len(v.rstrip("аяийеь")) >= 3
                )
            }
        elif field == "period":
            year = re.search(r"\b(?:19|20)\d{2}\b", question)
            month = next((i for i, m in enumerate(_MONTHS, 1) if m in question), None)
            if year:
                chosen = {
                    v for v in values if v.startswith(year[0]) and (not month or v.endswith(f"-{month:02}"))
                }
                if not chosen:
                    return None
        elif field == "minutes":
            duration = re.search(r"\b(\d{1,4})\s*(минут\w*|minutes?|час\w*|hours?)\b", question)
            if duration:
                chosen = {str(int(duration[1]) * (60 if duration[2].startswith(("час", "hour")) else 1))}
            elif re.search(r"\b(час[ау]?|hour)\b", question):
                chosen = {"60"}
            else:
                chosen = set()
        elif field == "currency" and not chosen:
            for rx, unit in ((r"доллар|\$", "usd"), (r"рубл|₽", "rub"), (r"евро|€", "eur")):
                if re.search(rx, question):
                    chosen = {unit}
                    break
        elif field == "kind" and not chosen:
            chosen = {v for v in values if _KIND.fullmatch(v)}
        if len(chosen) > 1:
            return None
        if chosen:
            keep[field] = chosen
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
    if not rows or (filters := _filter(rows, dimensions)) is None:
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
        lower, weight = divmod((len(pairs) - 1) * int(fraction), 100)
        take = lower + 1
        ascending = pairs[::-1]
        members = ascending[lower : lower + 2] if weight else ascending[lower : lower + 1]
        value = _money(Decimal(members[0][0] * (100 - weight) + members[-1][0] * weight) / 100)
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
        percentile=int(fraction) if rank else 0,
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
        if result.statistic == "linear":
            if not 0 < result.percentile <= 100:
                return False
            source += f"pos = (len(data)-1)*{result.percentile}\n"
            source += "i = pos//100\na = data[i]\nb = data[min(i+1,len(data)-1)]\n"
            source += "print(a + ((b-a)*(pos%100)+50)//100)"
        elif result.statistic == "rank":
            source += "print(data[k-1])"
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
