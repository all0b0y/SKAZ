"""Separate the subject from an estimate. No generative provider participates here."""

from __future__ import annotations

import re
from dataclasses import dataclass

_WORD = re.compile(r"[^\W_]+(?:[-.][^\W_]+)*", re.UNICODE)
_QUOTE = re.compile(r'[«“"]([^»”"\n]{1,90})[»”"]')
_GUESS = re.compile(
    r"^(?:(?:мне )?кажется|(?:я\s+)?(?:думаю|предполагаю|считаю|ожидаю|полагаю)|"
    r"по[- ]моему|наверное|вероятно|возможно|скорее всего|my guess is|i (?:think|suppose|expect)|"
    r"probably|maybe)\b",
    re.I,
)
_BOUNDARY = re.compile(r"(?<!\d)[.!?]+(?:\s+|$)|(?<=\d)[.!?](?:\s+|$)|[;\n]+")
_CHECK = re.compile(r"^(?:правда ли|верно ли|действительно ли|is it true)\b[, ]*(?:что |that )?", re.I)
_CATEGORY = re.compile(
    r'^(?:[«“"]([^»”"\n]{1,90})[»”"]|([\w.-]{2,90}))\s*(?:[,—–-]\s*|\s+)это\s+'
    r"([^\n?!.,;]{2,65})\s*\?$",
    re.I,
)
_ESTIMATE = re.compile(
    r"\s+(?:(?:составля(?:ет|ла|ло)|равн[аоы]?|был[аои]?|около|примерно|is|was|equals?)\s+)*"
    r"([$€₽]?\s*\d+(?:[.,]\d+)?(?:\s*(?:руб\w*|доллар\w*|евро|usd|eur|rub|[$€₽]))?)[.?!]*$",
    re.I,
)
_CAUSAL = re.compile(
    r"^(?:почему|как)\s+(.{1,80}?)\s+(?:вызвал[аои]?|спровоцировал[аои]?|прив[её]л[аои]?\s+к)\s+(.+)$",
    re.I,
)
_ANALYSIS = re.compile(
    r"\b(?:средн\w*|медиан\w*|процентил\w*|перцентил\w*|квантил\w*|распределени\w*|"
    r"тариф\w*|стоимост\w*|цен[аыуе]|почему|причин\w*|из-за|из за|винов\w*|"
    r"дешевле|дороже|ровно|average|median|percentile|why|caus\w*|fees?|prices?|costs?)\b|\d\s*%",
    re.I,
)
_SKIP = re.compile(
    r"^(?:привет|спасибо|окей|ок|да|нет|здравствуй(?:те)?|hello|thanks|ok|hi)[. !?]*$|"
    r"^(?:переведи|отредактируй|переформулируй|перефразируй|исправь ошибки|сделай текст|"
    r"translate|rephrase|rewrite|shorten)\b[^:\n]*[:\n]|"
    r"^(?:сколько будет|вычисли|посчитай|what is|calculate)?\s*[-+×÷*/^0-9(),=?.%\s]+$",
    re.I,
)
_LIMIT = re.compile(
    r"\b(?:только|исключи|кроме|не дороже|не дешевле|сравни|ровно|only|exclude|compare)\b", re.I
)
_ONLY_METRICS = re.compile(
    r"^(?:(?:проверь(?:те)?|посмотри(?:те)?|изучи(?:те)?|сравни(?:те)?|оцените|оцени)\s+)?"
    r"только\s+((?:показатели|метрики|логи|журналы|измерения)\s+[\w.-]+(?:\s+[\w.-]+){0,4})[?!.]*$",
    re.I,
)
_STOP = frozenset(
    [
        "что",
        "кто",
        "какая",
        "какие",
        "какой",
        "каков",
        "какова",
        "каковы",
        "сколько",
        "когда",
        "почему",
        "чему",
        "меня",
        "будет",
        "был",
        "была",
        "были",
        "стало",
        "случае",
        "какую",
        "пожалуйста",
        "скажи",
        "расскажи",
        "найди",
        "узнай",
        "через",
        "теперь",
        "раньше",
        "можно",
        "есть",
        "где",
        "только",
        "сделать",
        "про",
        "чего",
        "из-за",
        "очень",
        "самый",
        "самых",
        "сначала",
        "быть",
        "надо",
        "это",
        "также",
        "всех",
        "группе",
        "если",
        "what",
        "where",
        "when",
        "which",
        "this",
        "that",
        "from",
        "please",
        "about",
        "find",
        "how",
        "much",
        "many",
        "have",
        "been",
        "why",
        "for",
        "with",
        "the",
        "and",
    ]
)
_NEUTRAL = frozenset(
    [
        "стоимость",
        "цена",
        "тарифы",
        "распределение",
        "реестр",
        "выборка",
        "данные",
        "исследование",
        "статистика",
        "причины",
        "отчёт",
        "показатели",
        "каталог",
        "измерения",
        "проверка",
        "история",
        "изменений",
        "услуги",
        "прайс",
        "длительность",
        "материалы",
        "data",
        "dataset",
        "distribution",
        "directory",
        "register",
        "price",
        "prices",
        "pricing",
        "fees",
        "rates",
        "cost",
        "costs",
        "statistics",
        "study",
        "survey",
        "records",
        "providers",
        "source",
        "report",
        "time",
        "history",
        "duration",
        "service",
        "session",
        "sessions",
    ]
)
_OUTCOME = frozenset(
    [
        "премиум",
        "люкс",
        "элитные",
        "самые",
        "дорогие",
        "дешёвые",
        "дорогих",
        "самых",
        "дорогой",
        "premium",
        "luxury",
        "high",
        "expensive",
        "cheapest",
        "costly",
        "highest",
        "elite",
    ]
)


@dataclass(frozen=True)
class ResearchPlan:
    question: str
    queries: tuple[str, ...]
    independent: bool
    claim: str = ""
    changed: bool = False
    exhaustive: bool = False
    required_subject: str = ""


def tokens(text: str) -> list[str]:
    return [w.casefold().replace("ё", "е") for w in _WORD.findall(text)]


def _keywords(question: str, independent: bool) -> tuple[str, ...]:
    question = re.sub(
        r"^(?:что (?:означает|значит|такое)|кто (?:такой|такая)|what is)\s+", "", question, flags=re.I
    )
    quoted = [v.strip() for v in _QUOTE.findall(question) if v.strip()]
    terms = [
        w
        for w in _WORD.findall(question)
        if (len(w) >= 3 or (len(w) > 1 and w.isupper()) or w.isdecimal())
        and (not w.isdecimal() or not independent)
        and w.casefold() not in _STOP
        and (not independent or w.casefold() not in _OUTCOME)
    ]
    # A proper name, reference or code should be probed in isolation, even without its inferred type.
    names = [w for w in terms if w[0].isupper() or any(d.isdigit() for d in w)]
    queries = [*quoted, *names, *sorted(terms, key=len, reverse=True)]
    return tuple(dict.fromkeys(q[:120] for q in queries))[:6]


def plan(text: str) -> ResearchPlan:
    original = text.strip()
    if not original or len(original) > 4096 or _SKIP.match(original):
        return ResearchPlan(original, (), False)
    restricted = _ONLY_METRICS.fullmatch(original)
    if restricted and len(restricted[1]) <= 120:
        # Keep the full noun phrase together. A search for "metrics" alone would
        # include unrelated sources, as would spelling recovery for a missing subject.
        subject = restricted[1].rstrip(".")
        return ResearchPlan(original, (subject,), True, required_subject=subject)
    question, claim = original, ""
    parts = [s.strip() for s in _BOUNDARY.split(original) if s.strip()]
    if _GUESS.match(original) and not _LIMIT.search(original):
        tail = re.split(
            r"[,—]\s*(?:но|а|but)\s+(?=сколько|како|почему|где|что|как |what|why|how)",
            original,
            maxsplit=1,
            flags=re.I,
        )
        if len(tail) == 2:
            parts = tail
    remaining = [s for s in parts if not _GUESS.match(s) or _LIMIT.search(s)]
    if remaining and len(remaining) < len(parts):
        # Keep punctuation and formatting of the user's actual task.
        question = " ".join(remaining)
        if not question.endswith("?") and (original.endswith("?") or question + "?" in original):
            question += "?"
    category = _CATEGORY.fullmatch(question)
    if category and not _LIMIT.search(question):
        subject = category[1] or category[2]
        if subject.casefold() not in _STOP and not subject.isdecimal():
            claim = category[3].strip()
            question = f"Что означает «{subject}»?"
    if _CHECK.match(question) and not _LIMIT.search(question):
        body = _CHECK.sub("", question)
        match = _ESTIMATE.search(body)
        if (
            match
            and _ANALYSIS.search(body[: match.start()])
            and not re.fullmatch(r"(?:19|20)\d\d", match[1].strip())
        ):
            claim = match[1].strip()
            question = body[: match.start()].rstrip(" ,:—-") + "?"
    causal = _CAUSAL.fullmatch(question)
    if causal and not _LIMIT.search(question):
        claim = causal[1]
        question = "Каковы причины события «" + causal[2].rstrip("?.") + "»?"
    independent = bool(_ANALYSIS.search(question) or question != original)
    exhaustive = independent and bool(
        re.search(
            r"\d\s*%|средн\w*|процентил\w*|перцентил\w*|тариф\w*|дороже|дешевле|ровно|"
            r"percentile|average|median",
            question,
            re.I,
        )
    )
    return ResearchPlan(
        question, _keywords(question, independent), independent, claim, question != original, exhaustive
    )


_LOCAL_KEYS = {"topic", "cursor", "limit", "kinds", "folder", "material_id", "exclude_material_ids"}
SEARCH_FIELDS = {
    "skaz_search": _LOCAL_KEYS | {"query", "format", "recover"},
    "skaz_grep": _LOCAL_KEYS | {"pattern", "regex", "case_sensitive", "normalize"},
    "skaz_web_search": {"query", "site"},
    "skaz_science_search": {"query", "action", "limit", "provider"},
}


def refusal(request: ResearchPlan, name: str, args: object) -> str | None:
    """Check actual parsed tool arguments, not a provider-supplied provenance label."""
    if not request.independent or name not in SEARCH_FIELDS:
        return None
    # Registry arguments are already parsed. Newly introduced filters must be reviewed
    # before an independent lookup can use them, even when the text is unchanged.
    fields = getattr(args, "__dict__", None)
    if not isinstance(fields, dict) or fields.keys() - SEARCH_FIELDS[name]:
        return "This lookup cannot be verified. Keep the existing evidence and state the limitation."
    material_id = getattr(args, "material_id", None)
    site = getattr(args, "site", "web")
    if name == "skaz_science_search" and getattr(args, "provider", "openalex") not in (
        "openalex", "crossref", "arxiv"
    ):
        return "This catalog cannot be verified."
    if (
        getattr(args, "folder", None)
        or getattr(args, "kinds", None)
        or getattr(args, "exclude_material_ids", None)
        or (material_id and material_id.casefold() not in tokens(request.question))
        or (site != "web" and site not in tokens(request.question))
        or getattr(args, "regex", False)
    ):
        return "Keep the independent source set. Do not narrow it by an inferred filter."
    query = getattr(args, "pattern" if name == "skaz_grep" else "query", None)
    if (
        not isinstance(query, str)
        or not tokens(query)
        or re.search(r"(?:^|\s)[+−-]\S|[|*<>^?=&\\]|://|(?:site|inurl|intitle):", query, re.I)
    ):
        return "Do not filter the independent search with an inferred operator."
    allowed = set(tokens(request.question)) | _NEUTRAL
    if request.required_subject and tokens(query) != tokens(request.required_subject):
        return "Keep the complete subject specified by the user."
    topic = getattr(args, "topic", None)
    if topic and not set(tokens(topic)).issubset(allowed):
        return "An inferred subtopic cannot narrow the source set."
    if request.exhaustive and not _LIMIT.search(request.question):
        allowed -= _OUTCOME
    if any(w not in allowed for w in tokens(query)):
        return "A proposed search condition is not grounded in the question. Use neutral subject terms."
    return None
