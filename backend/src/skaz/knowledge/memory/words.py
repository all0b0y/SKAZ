"""Which records are about the same: by the beginnings of their words, without a model."""
from __future__ import annotations

import re

_STEMS = 24
_VOWELS = "аеиоуыэюя"
_STOP = frozenset(
    """
бы во вы да до ее ей ею за же из им их ко ли ль мы на не ни но ну об он от по со то ты уж
как что это для или мне меня мой моя мои мое чтобы если когда где куда откуда сколько какая какой какие
какое почему зачем нужно надо можно есть был была было были быть буду будет еще уже только очень
просто сейчас теперь потом тоже так там тут этот эта эти того этого все весь себя себе свой свою они
она оно его ему нас нам нами вас вам вами кто кого кому кем чего чем чей чья чье чьи
него нее них нем ней ним ними
наш наша наши наше ваш ваша ваши ваше твой твоя твои твое этой этих этом этим эту тот те тех тем
про при под над без после перед между через изо подо обо возле кроме около против среди ради
либо потому хотя пока будто также зато ведь даже снова опять лучше хочу
могу помоги подскажи расскажи объясни
напомни сделай сделать делать дай скажи пожалуйста the and for with that this what how why when where which
am an as at be by do he if in is it me my no of on or so to up us we
can could should would please help about from have has are was were does did not you your
she they them him her his its our their mine yours ours hers theirs who whom whose these those
but nor yet than then into onto over under through between before after without while since until
""".split())  # noqa: SIM905 — easier to read than a list

# A longer stop word can still be part of a name. Single letters are absent from _STOP.
_SHORT_WORDS = {word for word in _STOP if len(word) <= 2} | {
    "а", "б", "в", "ж", "и", "к", "о", "с", "у", "я", "a", "i", "аж", "де", "ка",
}


def folded(text: str) -> str:
    """As the search tables have it: people write «Алёна» and «Алена»."""
    return text.replace("ё", "е").replace("Ё", "Е")


def _stem(word: str) -> str:
    if len(word) < 5 or word.isdecimal():
        # «дача», «дачу», «мамы»: the last vowel of a short word is its ending.
        return word[:3] if len(word) == 4 and word[3] in _VOWELS + "ьй" else word
    return word[:len(word) - (1 if len(word) < 7 else 2 if len(word) < 10 else 3)]


def _meaning(text: str) -> list[str]:
    """Words that may carry meaning, as they were written."""
    return [word for word in re.findall(r"\w+", folded(text))
            if len(word) >= 2 and word.casefold() not in _STOP]


# Keep this vocabulary local to recall. Politeness, quantities and durations can still
# be important when checking whether a later fact replaces an older one.
_COMMON = re.compile(
    r"работа(?:ть|ет|ют|ешь|ем|л[аои]?)|провер(?:ь|ить|яй|ьте|ка|ку|яет)|состав(?:ь|ьте|ить)|"
    r"мож(?:ешь|ете)|получа(?:ется|лось)|помо(?:чь|жет)|написать|напиши|хотел[аи]?|текст[ауеы]?|"
    r"недел[яюеиь]|час(?:а|ов)?|минут[аыу]?|день|дня|дней|месяц(?:а|ев)?|год[ау]?|лет|"
    r"один|одн[аоу]|дв[ае]|дважды|три|четыре|пять|шесть|семь|восемь|девять|десять|"
    r"спасибо|привет|продолжай|пока|здравствуй(?:те)?|нуж(?:ен|на|ны)|"
    r"(?:хорош|плох|больш|маленьк|нов|стар|отличн|прекрасн|замечательн|великолепн|интересн|"
    r"классн|огромн|лучши?|худши?)"
    r"(?:ий|ый|ая|ое|ее|ие|ые|ую|ей|ой|ых|их|ого|его|им|ым|ом|ем|ому|ему|ыми|ими|о|а|и|ы|е)?|"
    r"лучше|хуже|супер|здорово|круто|молодец|понял[аи]?|понятно|ясно|класс|чудесно|превосходно|"
    r"неплохо|умница|молодцы|прелестно|благодарю|потрясающе|"
    r"good|better|best|bad|worse|worst|great|perfect|excellent|awesome|amazing|nice|wonderful|"
    r"cool|brilliant|fantastic|superb|terrific|lovely|impressive|incredible|fine|clever|"
    r"new(?:er|est)?|old(?:er|est)?|big(?:ger|gest)?|larg(?:e|er|est)|small(?:er|est)?|"
    r"works?|working|check|write|make|give|tell|show|explain|text|want|like|need|thanks?|hello|"
    r"one|two|three|four|five|six|seven|eight|nine|ten|days?|weeks?|months?|years?|hours?|minutes?"
)


def recall_terms(text: str) -> list[str]:
    # Keep the full spelling for compound names. Stemming before splitting
    # would lose the final letters of the second part.
    terms: dict[str, None] = {}
    previous = ""
    end = 0
    text = folded(text).casefold()
    for match in re.finditer(r"\w+\+\+|\w+#|[^\W_]+", text):
        word = match[0]
        if word in _SHORT_WORDS:
            previous = ""
            continue
        useful = word not in _STOP and not _COMMON.fullmatch(word)
        if useful and len(word) >= 2 and not word.isdecimal():
            terms[word] = None
        if (previous and re.fullmatch(r"[\s._‐‑–—-]+", text[end:match.start()])
                and len(previous + word) >= 3 and (previous + word).isalnum()
                and not (previous + word).isdecimal()):
            terms[previous + word] = None
        previous = word
        end = match.end()
        if len(terms) >= _STEMS:
            break
    return list(terms)[:_STEMS]


def recall_query(word: str) -> str:
    """FTS treats dots, hyphens and spaces alike. Only the last part can change its ending."""
    query = search_for(_stem(word))
    if word.isalnum() and 3 <= len(word) <= 48:
        for i in range(1, len(word)):
            first, last = word[:i], word[i:]
            if first in _SHORT_WORDS or last in _SHORT_WORDS:
                continue
            if len(last) == 3 and last[-1] in _VOWELS + "йь":
                endings = (*_VOWELS, "й", "ь", "ем", "ом", "ей", "ой", "ев", "ям", "ях", "ями")
                query += "".join(f' OR "{first} {last[:2]}{ending}"' for ending in endings)
            else:
                query += f' OR "{first} {_stem(last)}"' + ("*" if len(last) >= 3 else "")
    return query


def stems(text: str) -> list[str]:
    """Meaningful words. Two-character terms stay whole, longer words can match by prefix."""
    return list(dict.fromkeys(_stem(word.casefold()) for word in _meaning(text)))[:_STEMS]


def _is_short_name(stem: str) -> bool:
    return len(stem) == 3 and stem[2] in _VOWELS


def search_for(stem: str) -> str:
    """What full-text search looks for. A word like «Аня» has nothing left without its ending, so its
    forms are listed: «ан*» would also be every analysis."""
    if stem.endswith(("++", "#")):
        return f'"{stem.rstrip("+#")}"'
    if len(stem) == 2:
        return f'"{stem}"'
    forms = [f'"{stem[:2]}{ending}"' for ending in (*_VOWELS, "ей", "ой")] if _is_short_name(stem) else []
    return " OR ".join([f'"{stem}"*', *forms])


#: Words that records share without being about the same thing: who is meant, and what is wished.
_EVERYWHERE = re.compile(r"\d|пользовател|user|больш|хоч|хот[еия]|прос(?:и|ь|ят)")
_MONTHS = tuple(re.compile(pattern) for pattern in (
    r"январ\w{0,3}|January", r"феврал\w{0,3}|February", r"март(?:а|е|у|ом)?|March", r"апрел\w{0,3}|April",
    r"ма[йяюе]|маем|May", r"июн\w{0,2}|June", r"июл\w{0,2}|July", r"август\w{0,2}|August",
    r"сентябр\w{0,3}|September", r"октябр\w{0,3}|October", r"ноябр\w{0,3}|November",
    r"декабр\w{0,3}|December"))


def _month(word: str) -> int:
    """1 to 12, or 0. Written with a capital «Марта» is a person and «март» is a month."""
    return next((number for number, names in enumerate(_MONTHS, start=1) if names.fullmatch(word)), 0)


def subject(text: str) -> set[str]:
    return {_stem(word.casefold()) for word in _meaning(text)
            if not _month(word) and not _EVERYWHERE.match(word.casefold())}


def _alike(one: str, other: str) -> bool:
    """«Таблиц|ах» and «таблица|ми» are cut apart, «стол» and «столиц|у» are two words."""
    short, long = sorted((one, other), key=len)
    if len(long) == 3:
        return short == long or (short[:2] == long[:2] and _is_short_name(short) and _is_short_name(long))
    rest = long[len(short):]
    if not rest or len(short) < 3 or not long.startswith(short):
        return short == long
    if len(short) == 3:
        return len(rest) == 1 and rest in _VOWELS + "s"
    return (len(rest) == 1 and rest != "и") if len(short) == 4 else len(rest) <= 2


def _shared(words: set[str], other: set[str]) -> int:
    """How many of the words the other has too."""
    return sum(any(_alike(a, b) for b in other) for a in words)


def related(one: str, other: str) -> bool:
    """At least one word that means something: enough for a new value of the same thing."""
    return _shared(subject(one), subject(other)) > 0


def closes(new: str, old: str, *, careful: bool = False) -> bool:
    """Whether ``new`` may be a later value of ``old``. ``careful``, for health: a name alone is in every
    fact about that person, so two words have to be the same."""
    words = subject(old)
    return bool(words) and _shared(words, subject(new)) >= (min(2, len(words)) if careful else 1)


_DATE = re.compile(r"\b(\d{4})-(\d{2})-(\d{2})\b|\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b")


def values(text: str) -> set[str]:
    """Numbers and dates, however they are written: «5 октября 2026» is 2026-10-05."""
    found: set[str] = set()
    for match in _DATE.finditer(text):
        found |= {str(int(part)) for part in match.groups() if part}
    rest = _DATE.sub(" ", text)
    found |= {str(month) for word in re.findall(r"[^\W\d_]+", rest) if (month := _month(word))}
    found |= {number.replace(",", ".").lstrip("0") or "0" for number in re.findall(r"\d+(?:[.,:]\d+)*", rest)}
    return found


def covers(kept: str, dropped: str, *, every: bool = False) -> bool:
    """One record is enough for both: what stays has the numbers and dates of what goes, and half of its
    words. ``every``, for health: all of them, or an allergy to nuts would swallow one to fish."""
    gone = subject(dropped)
    enough = _shared(gone, subject(kept)) == len(gone) > 0 if every else tells(kept, dropped)
    return enough and values(dropped) <= values(kept)


def tells(record: str, fact: str) -> bool:
    """Whether the record of a chat gives the fact away: it has half of its words."""
    words = subject(fact)
    return bool(words) and 2 * _shared(words, subject(record)) >= len(words)
