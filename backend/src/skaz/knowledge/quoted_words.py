"""Detect quoted and reported speech in a user message."""
import re

_SAID = r"сказал\w*|написал\w*|говорит|говорил\w*|говорят|пишет|said|says|wrote|writes|told me"
#: Before the words, in the same sentence: someone else is speaking.
REPORTED_BEFORE = re.compile(
    rf"(?<!\w)(?:{_SAID}|по словам|согласно|утвержда\w*|цитат\w*|лектор\w*|преподавател\w*|спикер\w*|"
    r"автор\w*|в (?:лекции|статье|тексте|книге|видео|документе|материале|транскрипте|записи|письме)|"
    r"according to|claims|quot\w*|lecturer|speaker|author|"
    r"in the (?:lecture|article|text|book|video|document|transcript|recording|email))(?!\w)",
    re.IGNORECASE,
)
#: Inside the words: they frame someone else's statement («Лектор сказал: …», 'He said, "…"').
REPORTED_INSIDE = re.compile(
    rf"(?<!\w)(?:{_SAID})(?:\s*[,:]|\s+(?:что|that)(?!\w)|\s*[«“\"„])"
    r"|(?:^|[,;:]\s*)(?:по словам|согласно|according to)(?!\w)",
    re.IGNORECASE,
)


def _quoted(text: str, start: int) -> bool:
    """Whether ``start`` is inside quotation marks the user opened before it."""
    guillemets, curly, low, straight = 0, False, False, False
    for char in text[:start]:
        if char == "«":
            guillemets += 1
        elif char == "»":
            guillemets = max(0, guillemets - 1)
        elif char == "„":
            low = True
        elif char == "“":
            low, curly = (False, curly) if low else (low, True)
        elif char == "”":
            curly = False
        elif char == '"':
            straight = not straight
    return bool(guillemets) or curly or low or straight


def quoted_words(text: str, start: int) -> str | None:
    """Why the words at ``start`` are a quotation and not the user speaking; ``None``: they are not one."""
    line_start = text.rfind("\n", 0, start) + 1
    if text[line_start:].lstrip().startswith(">") or text[:start].count("```") % 2:
        return "These words are quoted or in a code block, not the user's own statement."
    if text[line_start:start].count("`") % 2 or _quoted(text, start):
        return "These words are inside quotation marks: the user is quoting someone, not stating it."
    return None
