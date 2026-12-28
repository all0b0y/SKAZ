"""Which topic the user's words name. The agent goes by the meaning; this only catches a slip.

Words that fit two topics equally well are for the user to settle, and a question that names another topic
better is looked at once more. The words are compared by their beginnings, without a model.
"""
from __future__ import annotations

import re
from dataclasses import dataclass

from ..memory.words import _stem, folded, stems
from .topic_store import TopicStore

#: A shorter beginning would be the beginning of too many words.
_LONG_ENOUGH = 5


@dataclass(frozen=True)
class Named:
    id: str
    title: str
    #: Everything the topic may be called by: its names, the request, the dossier, the titles of its papers.
    about: str
    archived: bool = False


def names(store: TopicStore) -> list[Named]:
    said: dict[str, list[str]] = {}
    for row, topic_id in store.everywhere():
        said.setdefault(topic_id, []).append(str(row.details["work"].get("title") or ""))
    return [Named(topic.id, topic.title, " ".join([
        topic.title, *topic.past_titles, topic.ask, *said.get(topic.id, []),
        *(note.text for note in store.notes(topic.id))]), topic.archived) for topic in store.topics()]


def marks(words: str, text: str) -> frozenset[str]:
    """The words that stand in the text, whatever their endings."""
    there = set(re.findall(r"\w+", folded(text).casefold()))
    short = {stem for stem in map(_stem, there) if len(stem) >= _LONG_ENOUGH}

    def matches(stem: str) -> bool:
        if len(stem) == 2:
            return stem in there
        return any(word.startswith(stem) for word in there) or any(stem.startswith(other) for other in short)

    return frozenset(stem for stem in stems(words) if matches(stem))


def rivals(words: str, chosen: Named, topics: list[Named], *, better: bool = False) -> list[Named]:
    """Other topics that these words name as well as the chosen one, or, with ``better``, clearly better.

    A title that has the words counts more than a dossier that has them. When not even the dossier of the
    chosen topic has any, the agent went by the meaning and there is nothing here to compare.
    """
    others = [topic for topic in topics if topic.id != chosen.id and topic.archived == chosen.archived]
    by_title = marks(words, chosen.title)
    said = by_title or marks(words, chosen.about)
    if not said:
        return []
    found = {topic.id: marks(words, topic.title if by_title else topic.about) for topic in others}
    return [topic for topic in others
            if said < found[topic.id] or (said == found[topic.id] and not better)]
