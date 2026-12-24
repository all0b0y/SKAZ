"""Whether an action was asked for by the user, in the message being answered.

The agent copies the words that ask for it, and SKAZ looks for them in the message itself. So the text of a
paper, of a source or of an earlier answer can never start an action, whatever it says.
"""
from __future__ import annotations

import re

from ..me.policy import quoted_words

MIN_REQUEST_CHARS = 2


def own_request(message: str, words: str) -> str | None:
    """Why these are not the user's own words of this message; ``None``: they are."""
    pieces = words.split()
    if len("".join(pieces)) < MIN_REQUEST_CHARS:
        return "Pass the words of the user's message that ask for this."
    reason = ("The user did not ask for this in their message. request holds their exact words from the "
              "message you are answering. If they did not ask, offer it in words and change nothing.")
    for match in re.finditer(r"\s+".join(map(re.escape, pieces)), message, re.IGNORECASE):
        refused = quoted_words(message, match.start())
        if refused is None:
            return None
        reason = refused
    return reason
