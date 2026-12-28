# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
import asyncio
import time
from contextlib import contextmanager

import pytest

from skaz.knowledge.mcp import bb_setup_mode
from skaz.knowledge.permissions.browser_tools import BrowserReadArgs
from tests.knowledge.test_bb_setup import SERVER, SKILL, Chat, chat, client  # noqa: F401

TOOL = "skaz_mcp_propose"


async def test_setup_card_does_not_ask_for_more_keys_than_the_bridge_accepts(chat):  # noqa: F811
    await chat.says("one", f"Configure this MCP server {SERVER}")
    names = [f"field{i}" for i in range(9)]
    headers = {"X-Workspace": " ".join(f"{{{n}}}" for n in names)}
    job = asyncio.create_task(chat.call(TOOL, url=SERVER, headers=headers))
    try:
        for _ in range(200):
            if job.done():
                error = job.result()
                assert error.get("isError") and any(word in str(error).lower() for word in ("too many", "limit"))
                return
            pending = [record for record in await chat.cards() if record["status"] == "pending"]
            if pending:
                card = pending[0]
                break
            await asyncio.sleep(.01)
        else:
            pytest.fail("No decision and no key limit error")
        requested = card["setup"]["fields"]
        status = await chat.decide(card, "allow", values={name: "fixture" for name in requested})
        if status != 204:
            assert await chat.decide(card, "deny") == 204
        await job
        assert status == 204, f"KEY_FIELDS card_fields={len(requested)} allow_http={status}, deny_http=204"
    finally:
        if not job.done():
            job.cancel()
            await asyncio.gather(job, return_exceptions=True)


async def test_installation_catalog_uses_saved_list_without_reaching_existing_apps(chat):  # noqa: F811
    assert not chat.contacted
    ext = chat.runtime.kb_extensions
    item = ext.save(await ext.check_server(SERVER))
    chat.contacted.clear()
    context = await chat.says("one", f"Установи скилл {SKILL}")
    assert "SETUP MODE is on" in context
    browse = await chat.data("skaz_mcp_list")
    assert browse["connections"][0]["id"] == item["id"] and not chat.contacted
    result = await chat.data("skaz_mcp_list", connection_id=item["id"])
    assert result["tools"]
    assert not chat.contacted, f"SETUP_REMOTE local_list=0 requests; detailed_list={len(chat.contacted)} requests"


async def test_setup_read_of_a_page_with_many_links_returns_useful_text(chat):  # noqa: F811
    address = "https://guide.test/setup"
    href = "https://guide.test/reference/" + "x" * 1240 + "/"
    anchors = "".join(f'<p><a href="{href}{i}">Reference {i}</a></p>' for i in range(40))
    chat.pages["guide.test/setup"] = ("<html><h1>Installation guide</h1>" + anchors + "</html>").encode()
    await chat.says("one", f"Настрой MCP по инструкции {address}")
    result = await chat.call("skaz_web_read", url=address)
    outcome = result["content"][0]["text"]
    assert len(chat.contacted) == 1
    assert not result.get("isError"), f"SETUP_PAGE allocated_links=40 link_chars={len(href)} actual={outcome}"
    assert "Installation guide" in outcome


async def test_setup_follow_selects_the_first_displayed_link(chat):  # noqa: F811
    # BrowserReadArgs is the tool schema when the desktop browser bridge is enabled.
    run = chat.grant["activation_id"]
    mode = chat.runtime.kb_bb_mcp.setup
    menu = "https://other-guide.test/menu"
    chat.pages["other-guide.test/menu"] = (
        '<html><a href="/index">Index</a>' + ''.join(
            f'<a href="/install-{i}">Install {i}</a>' for i in range(40)) + '</html>').encode()
    chat.pages["other-guide.test/index"] = b"This is the index."
    chat.pages["other-guide.test/install-0"] = b"This is install 0."
    await chat.says("one", f"Подключи MCP по инструкции {menu}")
    listed = await mode.read(run, BrowserReadArgs(url=menu))
    assert listed and listed["links"][0]["url"].endswith("/install-0")
    followed = await mode.read(run, BrowserReadArgs(url=menu, follow=1))
    assert followed and followed["url"].endswith("/install-0"), (
        f"FOLLOW_SHOWN first={listed['links'][0]['url']} followed={followed and followed['url']}"
    )


async def test_install_failure_after_allow_settles_the_decision_card(chat, monkeypatch):  # noqa: F811
    def fail(_check):
        raise OSError("fixture: temporary disk failure")

    monkeypatch.setattr(chat.runtime.kb_extensions, "save", fail)
    await chat.says("one", f"Поставь скилл {SKILL}, пожалуйста")
    job, card = await chat.asks("skaz_skill_install", url=SKILL)
    try:
        assert await chat.decide(card, "allow") == 204
        result = await job
        assert result.get("isError") and not await chat.installed("skills")
        finished = next(row for row in await chat.cards() if row["id"] == card["id"])
        assert finished["effect"] == "failed", (
            f"INSTALL_IO tool_error={result.get('isError')} card_effect={finished['effect']}"
        )
    finally:
        if not job.done():
            job.cancel()
            await asyncio.gather(job, return_exceptions=True)


async def test_setup_checks_an_unchanged_prompt_only_once_per_turn(chat, monkeypatch):  # noqa: F811
    await chat.says("one", "Tell me the local time in plain words. " * 300)
    mode = chat.runtime.kb_bb_mcp.setup
    db = chat.runtime.kb.db
    original = db.read
    reads = 0
    classifications = 0
    classify = bb_setup_mode.is_setup

    @contextmanager
    def counted():
        nonlocal reads
        reads += 1
        with original() as connection:
            yield connection

    def counted_classification(given):
        nonlocal classifications
        classifications += 1
        return classify(given)

    monkeypatch.setattr(db, "read", counted)
    monkeypatch.setattr(bb_setup_mode, "is_setup", counted_classification)
    started = time.perf_counter()
    run = chat.grant["activation_id"]
    for _ in range(10):
        assert not mode.on(run)
    elapsed = (time.perf_counter() - started) * 1000
    assert classifications == 1, (
        f"SETUP_DIAGNOSTIC on_calls=10 classifications={classifications} db_read_contexts={reads} ms={elapsed:.2f}"
    )
