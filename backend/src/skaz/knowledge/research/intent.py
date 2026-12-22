"""Separate the subject from an estimate. No generative provider participates here."""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass

from ..index.source_queries import is_function_word, word_key

_WORD = re.compile(r"[^\W_]+(?:[-.][^\W_]+)*", re.UNICODE)
_QUOTE = re.compile(r'[«“"]([^»”"\n]{1,90})[»”"]')
_GUESS = re.compile(
    r"^(?:(?:мне )?кажется|(?:я\s+)?(?:думаю|предполагаю|считаю|ожидаю|полагаю)|"
    r"по[- ]моему|наверное?|вероятно|возможно|видимо|скорее всего|моя оценка|"
    r"my (?:guess|estimate) is|i (?:think|suppose|expect|believe|assume|guess)|"
    r"i(?:['’]d| would) (?:guess|say|expect)|probably|perhaps|presumably|maybe)\b",
    re.I,
)
# A sum, a share or a bare number. Codes, versions and dates such as host-250, GPT-4 or 1.2.3 are not one.
_FIGURE = re.compile(
    r"(?<![\w.-])(?P<sign>[$€₽£]\s?)?(?P<number>\d{1,3}(?:[ \u00a0,]\d{3})+|\d+(?:[.,]\d+)?)"
    r"(?:[kк]\b|(?P<unit>\s?(?:%|[$€₽£]|(?:тыс|млн|млрд|руб|доллар|евро|процент|usd|eur|rub|gbp|percent|"
    r"dollar|euro|pound|buck|thousand|million|billion)\w*)))?(?!\w|[.,]\d)",
    re.I,
)
_MODEL = re.compile(r"\b([A-ZА-ЯЁ][\w-]*|[a-z]+[A-Z]\w*) (\d{1,2}(?:\.\d+)?)\b(?!\s?[%$€₽£])")
_AMOUNT_WORD = re.compile(
    r"(?:двест|трист|четырест|пятьсот|шестьсот|семьсот|восемьсот|девятьсот|тысяч|миллион|миллиард)\w*|"
    r"сто|ста|тыс|млн|млрд|hundreds?|thousands?|millions?|billions?",
    re.I,
)
_ABOUT = r"(?:около|примерно|приблизительно|порядка|где[- ]то|about|around|roughly|approximately|some)"
_HEDGE = (
    r"(?:(?:мне\s+)?кажется|наверное?|видимо|вероятно|возможно|(?:я\s+)?(?:думаю|предполагаю)|скорее всего|"
    r"может(?:\s+быть)?|типа|like|maybe|probably|perhaps|i (?:think|guess)|i(?:['’]d| would) (?:guess|say))"
)
_SUM = r"[$€₽£]?\s?\d[\d .,\u00a0]*(?:[kк]\b)?(?:\s?(?:%|[$€₽£]|(?:тыс|млн|руб|доллар|евро|процент|usd|eur|"
_SUM += r"rub|percent|dollar|euro|pound|buck|thousand|million)\w*)){0,2}"
#: «…, наверное 250 долларов?» — the user's own estimate after a question that asks for the value.
_ASIDE = re.compile(
    rf"[\s,;:—–-]+(?:{_HEDGE}[\s,:—–-]*(?:что\s+|это\s+)?{_ABOUT}?|{_ABOUT})\s*{_SUM}\s*[?!.]*$", re.I
)
#: «…, это из-за DNS?» after a question about the cause.
_CAUSE_ASIDE = re.compile(
    rf"(?:\s*[,;:—–]\s*|\s+-\s+|\s+(?={_HEDGE}))(?:{_HEDGE}[\s,:—–-]*)?(?:это\s+|is it\s+|was it\s+)?"
    r"(?:из-за|because of|due to)\s+([^?]{1,80}?)\s*\?$",
    re.I,
)
_WHY = re.compile(r"^(?:почему|отчего|из-за чего|why)\b", re.I)
#: The figure itself is the answer. A search that already names one can only confirm it.
_VALUE = re.compile(
    r"\b(?:сколько|поч[её]м|каков[аы]?|какой процент|как(?:ая|ую) дол[яю]|насколько|"
    r"how (?:much|many|long|often|big|large|old|far|fast|high)|what (?:percent(?:age)?|share|proportion)|"
    r"(?:средн|медиан|процентил|перцентил|стоимост|зарплат|тариф|расцен|percentile|salar)\w*|"
    r"цен[аыуе]|average|median|prices?|costs?|fees?|rates?)\b",
    re.I,
)
_WHEN = re.compile(
    r"(?:^|[.?!]\s+|\b(?:скажи|найди|узнай|подскажи|напомни|tell me|find(?: out)?)\s*,?\s+)(?:когда|when)\b|"
    r"\b(?:в каком году|в каком месяце|какого числа|(?:what|which) (?:year|date|month))\b",
    re.I,
)
_YES_NO = re.compile(r"^(?:is|are|was|were|does|do|did)\b", re.I)
_TAG = re.compile(r"[\s,—–-]+(?:верно|правда|правильно|так|да|right|correct|yes)\s*\?$", re.I)
_ASKS_OPEN = re.compile(
    r"\b(?:сколько|как(?:ой|ая|ое|ие|ую|их)|каков\w*|где|кто|когда|почему|что|чем|чему|which|what|where|who|when|"
    r"why|how|найди|покажи|find|show|упомина\w*|написан\w*|встреча\w*|указан\w*|mention\w*|written)\b",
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
        "does",
        "did",
        "per",
        "верно",
        "правда",
        "около",
        "примерно",
        "случилось",
        "произошло",
        "говорится",
        "известно",
        "материалах",
        "источниках",
        "документах",
        "заметках",
        "happened",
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
_OUTCOME_FORM = re.compile(
    r"премиальн\w*|элитн\w*|люксов\w*|дорог(?:ой|ая|ое|ие|их|им|ими|ого|ому|остоящ\w*)|деш[её]в\w*|"
    r"сам(?:ый|ая|ое|ые|ых|ым|ыми)|premium|luxur\w*|expensive|cheap\w*|costl\w*|high-end|top-tier",
    re.I,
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


@dataclass(frozen=True)
class Grounds:
    """What the user added and what this answer has already read. Never the model's own expectation."""

    quoted: str = ""  # passages, selections and mentions sent with this very question
    earlier: str = ""  # previous questions of the chat, with their guesses set aside
    words: frozenset[str] = frozenset()  # vocabulary keys of the sources opened so far
    materials: frozenset[str] = frozenset()


def vocabulary(texts: Iterable[str]) -> set[str]:
    """Keys of the words, and names that end in a number: «iPhone 17» is a subject, «250» alone is not."""
    known: set[str] = set()
    for text in texts:
        known.update(word_key(word) for word in tokens(text))
        known.update(_model(match) for match in _MODEL.finditer(text))
    return known


def _model(match: re.Match[str]) -> str:
    return f"{match[1].casefold()} {match[2]}"


def tokens(text: str) -> list[str]:
    return [w.casefold().replace("ё", "е") for w in _WORD.findall(text)]


def _figures(text: str) -> dict[str, tuple[bool, bool]]:
    """Every separate number with two facts: is it a sum or share, and can it be a year."""
    found: dict[str, tuple[bool, bool]] = {}
    for match in _FIGURE.finditer(text):
        number = re.sub(r"[ \u00a0]|,(?=\d{3}\b)", "", match["number"]).replace(",", ".")
        money = bool(match["sign"] or match["unit"])
        found[number] = money, not money and bool(re.fullmatch(r"(?:19|20)\d\d", number))
    return found


def _doubted(question: str) -> str:
    """The figure in «Час стоит 250 долларов, верно?» is what the user wants checked, not a search term."""
    if not question.endswith("?") or _LIMIT.search(question) or _ASKS_OPEN.search(_TAG.sub("", question)):
        return ""
    for match in _FIGURE.finditer(question):
        money = match["sign"] or match["unit"]
        rough = re.search(_ABOUT + r"\s*$", question[: match.start()], re.I)
        if rough or (money and (_YES_NO.match(question) or _TAG.search(question))):
            return match[0].strip()
    return ""


def _keywords(question: str, independent: bool, claim: str = "") -> tuple[str, ...]:
    question = re.sub(
        r"^(?:что (?:означает|значит|такое)|кто (?:такой|такая)|what is)\s+", "", question, flags=re.I
    )
    quoted = [v.strip() for v in _QUOTE.findall(question) if v.strip()]
    doubted = set(tokens(claim))
    terms = [
        w
        for w in _WORD.findall(question)
        if (len(w) >= 3 or (len(w) > 1 and w.isupper()) or w.isdecimal())
        and (not w.isdecimal() or not independent)
        and w.casefold() not in doubted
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
    if not _LIMIT.search(question):
        if _VALUE.search(question) and (aside := _ASIDE.search(question)):
            before = question[: aside.start()].rstrip(" ,:—–-")
            period = any(year for _, year in _figures(aside[0]).values())
            if not period and _VALUE.search(before) and _ASKS_OPEN.search(before):
                question = before + "?"
        if _WHY.match(question) and (aside := _CAUSE_ASIDE.search(question)):
            claim = aside[1].strip()
            question = question[: aside.start()].rstrip(" ,:—–-") + "?"
    if not claim and question == original:
        claim = _doubted(question)
    causal = _CAUSAL.fullmatch(question)
    if causal and not _LIMIT.search(question):
        claim = causal[1]
        question = "Каковы причины события «" + causal[2].rstrip("?.") + "»?"
    independent = bool(_ANALYSIS.search(question) or question != original or claim)
    exhaustive = independent and bool(
        re.search(
            r"\d\s*%|средн\w*|процентил\w*|перцентил\w*|тариф\w*|дороже|дешевле|ровно|"
            r"percentile|average|median",
            question,
            re.I,
        )
    )
    return ResearchPlan(
        question,
        _keywords(question, independent, claim if question == original else ""),
        independent,
        claim,
        question != original,
        exhaustive,
    )


_LOCAL_KEYS = {"topic", "cursor", "limit", "kinds", "folder", "material_id", "exclude_material_ids"}
SEARCH_FIELDS = {
    "skaz_search": _LOCAL_KEYS | {"query", "format", "recover"},
    "skaz_grep": _LOCAL_KEYS | {"pattern", "regex", "case_sensitive", "normalize"},
    "skaz_web_search": {"query", "site"},
    "skaz_science_search": {"query", "action", "limit", "provider"},
}


#: A word nobody used yet is a smaller step away from the question than a presumed value or a filter.
UNFAMILIAR = "Not in the question or in a source opened for this answer: "


def _presumed(request: ResearchPlan, query: str, grounds: Grounds) -> list[str]:
    """Figures that only the model could have supplied, in a query for the very thing being asked."""
    value = bool(_VALUE.search(request.question))
    doubted = _figures(request.claim)
    known = _figures(request.question) | _figures(grounds.quoted)
    if not value:
        known |= _figures(grounds.earlier)
    names = vocabulary([request.question, grounds.quoted]) | grounds.words
    dated = bool(_WHEN.search(request.question))
    lowered = query.casefold()
    presumed = []
    for number, (money, year) in _figures(query).items():
        if number in doubted:
            presumed.append(number)
        elif number not in known and (money or (dated if year else value)):
            # «iPhone 17» is a name when a source or the user wrote it so. A sum never is.
            named = any(m[0] in names for m in re.finditer(rf"[\w-]+ {re.escape(number)}\b", lowered))
            if money or not named:
                presumed.append(number)
    if value:
        said = set(tokens(request.question + " " + grounds.quoted))
        presumed += [w for w in tokens(query) if _AMOUNT_WORD.fullmatch(w) and w not in said]
    return presumed


def _familiar(word: str, known: set[str]) -> bool:
    key = word_key(word)
    if key in known:
        return True
    # «задержек» and «задержки» differ inside the stem. Compare long Russian words by their beginning.
    if len(key) < 6 or not re.fullmatch("[а-я]+", key):
        return False
    size = max(5, (3 * len(key) + 3) // 4)
    return any(other[:size] == key[:size] and 3 * len(other) <= 4 * size for other in known)


def refusal(request: ResearchPlan, name: str, args: object, grounds: Grounds | None = None) -> str | None:
    """Check actual parsed tool arguments, not a provider-supplied provenance label.

    A presumed figure is refused for every question. An independent question also keeps its
    vocabulary: the user's words, neutral terms and words read in the sources, in any form."""
    if name not in SEARCH_FIELDS:
        return None
    grounds = grounds or Grounds()
    query = getattr(args, "pattern" if name == "skaz_grep" else "query", None)
    if isinstance(query, str):
        # The counts and ranges of an expression that looks for any price are not a price.
        literal = re.sub(r"\{[\d,]*\}|\[[^\]]*\]|\\.", " ", query) if getattr(args, "regex", False) else query
        if presumed := _presumed(request, literal, grounds):
            return (
                "Do not search for a value you expect: " + ", ".join(presumed[:5]) + ". Search for the "
                "subject and what is measured. The sources supply the value."
            )
    if not request.independent:
        return None
    # Registry arguments are already parsed. Newly introduced filters must be reviewed
    # before an independent lookup can use them, even when the text is unchanged.
    fields = getattr(args, "__dict__", None)
    if not isinstance(fields, dict) or fields.keys() - SEARCH_FIELDS[name]:
        return "This lookup cannot be verified. Keep the existing evidence and state the limitation."
    # A sample for a calculation stays whole. Otherwise a found source can be searched further or skipped.
    found = frozenset() if request.exhaustive else grounds.materials
    material_id = getattr(args, "material_id", None)
    site = getattr(args, "site", "web")
    if name == "skaz_science_search" and getattr(args, "provider", "openalex") not in (
        "openalex", "crossref", "arxiv"
    ):
        return "This catalog cannot be verified."
    if (
        getattr(args, "folder", None)
        or getattr(args, "kinds", None)
        or set(getattr(args, "exclude_material_ids", None) or ()) - found
        or (material_id and material_id not in found
            and material_id.casefold() not in tokens(request.question))
        or (site != "web" and site not in tokens(request.question))
        or getattr(args, "regex", False)
    ):
        return "Keep the independent source set. Do not narrow it by an inferred filter."
    if (
        not isinstance(query, str)
        or not tokens(query)
        or re.search(r"(?:^|\s)[+−-]\S|[|*<>^?=&\\]|://|(?:site|inurl|intitle):", query, re.I)
    ):
        return "Do not filter the independent search with an inferred operator."
    if request.required_subject and tokens(query) != tokens(request.required_subject):
        return "Keep the complete subject specified by the user."
    topic = getattr(args, "topic", None)
    if topic and (_presumed(request, topic, grounds) or _outcome(request, topic)):
        # The label itself selects nothing, but it must not smuggle in the expected result either.
        return "Name the topic by its subject, not by the expected result."
    if outcome := _outcome(request, query):
        return "Do not search for the expected result: " + ", ".join(outcome[:5]) + "."
    known = vocabulary([request.question, grounds.quoted, grounds.earlier]) | vocabulary(_NEUTRAL)
    if not request.exhaustive:
        known |= grounds.words
    unknown = [w for w in tokens(query) if not is_function_word(w) and not _familiar(w, known)]
    if unknown:
        return UNFAMILIAR + ", ".join(unknown[:5]) + ". Use its subject words or neutral terms."
    return None


def _outcome(request: ResearchPlan, text: str) -> list[str]:
    """«Премиум» or «самые дорогие» pick the sample by its result. Only the user may set that condition."""
    unconditional = request.exhaustive and not _LIMIT.search(request.question)
    said = set() if unconditional else set(tokens(request.question))
    return [w for w in tokens(text) if (w in _OUTCOME or _OUTCOME_FORM.fullmatch(w)) and w not in said]
