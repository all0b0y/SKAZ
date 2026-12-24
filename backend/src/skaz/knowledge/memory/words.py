"""Which records are about the same: by the beginnings of their words, without a model."""
from __future__ import annotations

import re

_STEMS = 24
_VOWELS = "аеиоуыэюя"
_STOP = frozenset(
    """
как что это для или мне меня мой моя мои моё чтобы если когда где куда откуда сколько какая какой какие
какое почему зачем нужно надо можно есть был была было были быть буду будет ещё еще уже только очень
просто сейчас теперь потом тоже так там тут этот эта эти того этого всё все весь себя себе свой свою они
она оно его ему нас нам вас вам ты вы про при под над без после перед между через снова опять лучше хочу
могу помоги подскажи расскажи объясни
напомни сделай сделать делать дай скажи пожалуйста the and for with that this what how why when where which
can could should would please help about from have has are was were does did not you your my me
""".split())  # noqa: SIM905 — easier to read than a list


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
            if len(word) > 2 and word.casefold() not in _STOP]


def stems(text: str) -> list[str]:
    """Beginnings of the words that carry meaning. Endings change in Russian, beginnings hardly do."""
    return list(dict.fromkeys(_stem(word.casefold()) for word in _meaning(text)))[:_STEMS]


def _is_short_name(stem: str) -> bool:
    return len(stem) == 3 and stem[2] in _VOWELS


def search_for(stem: str) -> str:
    """What full-text search looks for. A word like «Аня» has nothing left without its ending, so its
    forms are listed: «ан*» would also be every analysis."""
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
