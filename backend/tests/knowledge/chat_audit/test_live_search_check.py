"""Found live on 28 December 2026: DuckDuckGo asked for a human check, SKAZ called it an empty result, and the
agent asked the user to approve the same search again."""
from __future__ import annotations

from ..test_browser_tools import Browsing, browser

__all__ = ["browser"]


async def test_human_check_is_named_to_the_agent_and_in_the_history(browser: Browsing) -> None:
    browser.grant()
    browser.desktop.results = {"error": "human_check"}
    result = await browser.search(site="web")
    assert result.is_error
    for words in ("human check", "won’t help", "Wikipedia"):
        assert words in result.text, result.text
    saved = browser.broker.store.get(browser.records[-1].id)
    assert saved is not None and saved.execution == "error"
    assert saved.execution_error and "human check" in saved.execution_error
