"""Whether an action was asked for by the user, in the message being answered.

The agent copies the words that ask for it, and SKAZ looks for them in the message itself. So the text of a
paper, of a source or of an earlier answer can never start an action, whatever it says.
"""
from __future__ import annotations

import re

from ..memory.words import folded
from ..quoted_words import REPORTED_BEFORE, REPORTED_INSIDE, quoted_words

MIN_REQUEST_CHARS = 2
_PUNCTUATION = str.maketrans({
    **dict.fromkeys("‐‑‒–—―−﹘﹣－", "-"),
    **dict.fromkeys("«»‹›„“”‟＂", '"'),
    **dict.fromkeys("‘’‚‛ʼ＇", "'"),
})
_CLAUSE = re.compile(r"[;.!?…]|\s-\s|\b(?:но|а|зато|but|instead)\b", re.IGNORECASE)
_COMMA = re.compile(r",(?!\s*(?:что(?:бы?)?|that)\b)", re.IGNORECASE)
_ASIDE = re.compile(r",\s*(?:please|пожалуйста)\s*,", re.IGNORECASE)
_SOURCE = re.compile(
    r"\b(?:из\s+(?:статьи|книги|текста|документа)|(?:in|from)\s+(?:(?:an?|the)\s+)?"
    r"(?:article|paper|text|book)|(?:paper|article)\s+(?:states|reads))\b", re.IGNORECASE)
_BOUNDARY = re.compile(r"[\r\n(\[]|\b(?:поэтому|так\s+что|so)\b", re.IGNORECASE)
_PARENTHESES = re.compile(r"\([^()\r\n]*\)|\[[^\[\]\r\n]*\]")
# Consume just the polite turn. A second negation can still forbid the action that follows.
_TOKEN = re.compile(
    r"(?P<polite>почему\s+бы(?:\s+(?:тебе|вам|нам))?\s+не"
    r"|не\s+(?:мог(?:ла|ли)?\s+бы|хотел[аи]?\s+бы(?=\s+(?:ты|вы)\b)|може(?:шь|те)|хочешь|хотите"
    r"|забудь(?:те)?|забывай(?:те)?)"
    r"|why\s+(?:not|don'?t\s+(?:you|we))|(?:ca|could|would|wo)n't\s+you"
    r"|(?:don'?t|do\s+not)\s+forget(?:\s+to)?)\b"
    r"|\w+(?:'\w+)?", re.IGNORECASE,
)
_NEGATION = re.compile(r"не|ни|никогда|not|never|no|cannot|\w+n't|dont")
# These words can govern a dependent action, even across a subject or a subordinate clause.
_GOVERNOR = re.compile(
    r"надо|нужно|стоит|следует|хочу|хотим|хотел[аи]?|просил[аи]?|прошу|просим|разрешаю|"
    r"(?:смей|вздумай)(?:те)?|"
    r"want|wish|need|ask(?:ed|ing)?|request(?:ed)?|allow(?:ed)?|let|tell|told|dare"
)
_SPEAKER = {"я", "мы", "i", "we"}
_AUXILIARY = {"ведь", "do", "did", "am", "are", "was", "were", "have", "can", "could", "would"}
_INTRO = {"прошу", "тебя", "вас", "пожалуйста", "пока", "давай", "давайте", "ты", "вы", "нет",
          "please", "ask", "let's", "you"}
_PARTICLES = {"даже", "пока", "сейчас", "больше", "ничего", "пожалуйста",
              "please", "ever", "even", "to", "you"}


def _spelling(text: str) -> str:
    # Keep offsets for checking the original quotation marks. Apostrophes inside words stay put.
    return re.sub(r"(?<!\w)'|'(?!\w)", '"', folded(text).translate(_PUNCTUATION))


def _attributed(text: str) -> bool:
    return bool(REPORTED_BEFORE.search(text) or _SOURCE.search(text))


def _negated(clause: str, words: str, *, correction: bool) -> bool:
    # Ignore complete asides. An open parenthesis puts the request inside a new clause.
    before = _BOUNDARY.split(_PARENTHESES.sub(" ", clause))[-1]
    # A correction may contain its own exclusions. Always check what the agent left out.
    scope = before if correction else before + " " + words
    # A bare negation modifies the next word. A negated governor also covers its dependent clause.
    direct = governed = False
    first_person = has_object = False
    for token in _TOKEN.finditer(scope):
        if token["polite"]:
            continue
        word = token[0].casefold()
        copied = token.start() >= len(before)
        if copied and word in _SPEAKER:
            first_person = True
            continue
        if copied and word in _AUXILIARY:
            continue
        if word in {"просто", "just"}:
            # This starts another request only after a complement, never between a verb and its infinitive.
            if has_object:
                governed = False
            continue
        if word in {"нельзя", "запрещено", "запрещаю", "forbid"} or (direct and _GOVERNOR.fullmatch(word)):
            governed = True
            has_object = False
        elif _NEGATION.fullmatch(word):
            direct = True
            continue
        elif copied and word in _INTRO:
            first_person = False
            continue
        elif word in _PARTICLES and (direct or not copied):
            continue
        elif copied:
            # A first-person statement can deny a wish or a request, but isn't itself an imperative.
            return governed or (direct and not first_person)
        elif word not in _INTRO and word not in {"чтобы", "чтоб", "что", "that"}:
            has_object = True
        direct = False
    return direct or governed


def _refusal(message: str, text: str, match: re.Match[str], *, correction: bool) -> str | None:
    # A copied opening quote or Markdown marker is not evidence that the words are the user's.
    first = re.search(r"\w", match.group())
    if first is None:
        return "Pass the words of the user's message that ask for this."
    start = match.start() + first.start()
    if quoted := quoted_words(message, start) or quoted_words(text, start):
        return quoted
    before = _ASIDE.sub(" ", text[:start])
    # A comma can separate two requests, but also introduce a quote or a subordinate clause.
    sentence = _CLAUSE.split(before)[-1]
    clause = _COMMA.split(sentence)[-1]
    words = text[start:match.end()]
    lead, colon, _ = words.partition(":")
    if (_attributed(clause) or REPORTED_INSIDE.search(sentence)
            or REPORTED_INSIDE.search(words) or (colon and _attributed(lead))):
        return "These words report what someone else said or wrote."
    if _negated(clause, words, correction=correction):
        return "These words are negated. Leave the topic as it is."
    return None


def own_request(message: str, words: str, *, correction: bool = False) -> str | None:
    """Why these are not the user's own words of this message; ``None``: they are."""
    pieces = _spelling(words).split()
    if len("".join(pieces)) < MIN_REQUEST_CHARS:
        return "Pass the words of the user's message that ask for this."
    reason = ("The user did not ask for this in their message. request holds their exact words from the "
              "message you are answering. If they did not ask, offer it in words and change nothing.")
    text = _spelling(message)
    pattern = r"\s+".join(map(re.escape, pieces))
    for match in re.finditer(r"(?<!\w)" + pattern + r"(?!\w)", text, re.IGNORECASE):
        refused = _refusal(message, text, match, correction=correction)
        if refused is None:
            return None
        reason = refused
    return reason
