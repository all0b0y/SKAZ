"""Приёмка A9, поправка к A8: место установки и пояснение перед названием — не тема."""
from __future__ import annotations

import pytest

from skaz.knowledge.extensions.intent import setup_request


@pytest.mark.parametrize("text", [
    "Install Notion on my Mac via MCP",
    "Install this on my computer: the Figma plugin",
    "Please install that one on Windows: the GitHub skill",
    "Connect Obsidian on this laptop to the Tasks MCP server",
    "Install the thing we talked about: the Notion connector",
    "Установи то, о чём мы говорили: навык для таблиц",
])
def test_a_place_or_an_explanation_is_not_a_topic(text):
    assert setup_request(text)


@pytest.mark.parametrize("text", [
    "Connect the chapter on plugins with the essay", "Connect my notes on MCP with the lecture",
    "Add to the summary what they said regarding skills", "Install guides on MCP: compare them",
    "Подключи к докладу раздел о коннекторах", "Set up a meeting about the plugin",
])
def test_a_topic_is_still_not_a_setup(text):
    assert not setup_request(text)
