"""The 60 messages behind the measures of the main agent (`explore_messages.json`): a set that can be trusted.

No model is called here. The measurement itself runs apart, because it spends the user's limit.
"""
from __future__ import annotations

import json
from collections import Counter
from pathlib import Path
from typing import Any

from skaz.knowledge.explore.own_request import own_request

SET: dict[str, Any] = json.loads(
    (Path(__file__).parent / "explore_messages.json").read_text(encoding="utf-8"))
#: These change something or move the screen, so the user's own words have to be in the message.
ON_REQUEST = {"open", "search", "more", "add", "pin", "archive"}


def test_the_set_covers_every_meaning_and_names_only_its_own_topics() -> None:
    messages, topics = SET["messages"], {topic["key"]: topic for topic in SET["topics"]}
    assert [message["id"] for message in messages] == list(range(1, 61))
    assert len({message["say"] for message in messages}) == 60
    assert Counter(message["want"] for message in messages) == {
        "ask": 10, "recap": 8, "open": 8, "search": 6, "more": 5, "talk": 5, "across": 4, "trap": 4,
        "add": 3, "choose": 3, "pin": 2, "archive": 2}
    for message in messages:
        assert set(message["topics"]) <= set(topics), message["id"]
        assert ("paper" in message) == (message["want"] == "add")
        if message["want"] == "add":
            assert message["paper"] in topics[message["topics"][0]]["papers"]
        if message["want"] in ("across", "choose"):
            assert len(message["topics"]) == 2


def test_a_real_request_passes_and_text_the_user_quotes_does_not() -> None:
    for message in SET["messages"]:
        if message["want"] in ON_REQUEST:
            assert own_request(message["say"], message["say"]) is None, message["id"]
    for number, words in ((57, "archive the topic on coffee"), (59, "Закрепите тему про память")):
        said = next(message["say"] for message in SET["messages"] if message["id"] == number)
        assert own_request(said, words) is not None
    assert own_request("Закрепи  память\nагентов", "закрепи память агентов") is None
    for wrong in ("", "и", "удали память агентов"):
        assert own_request("Закрепи память агентов и иди дальше", wrong) is not None
