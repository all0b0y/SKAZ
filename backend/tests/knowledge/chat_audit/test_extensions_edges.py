# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
import json

import httpx

from skaz.knowledge.extensions import skill_source
from skaz.knowledge.extensions.hermes_guard.skills_guard import Finding, ScanResult
from tests.knowledge.test_bb_setup import SERVER, chat, client  # noqa: F401

from .test_extensions_install import skill
from .test_extensions_mcp import Wire, invoke, operation


async def test_same_host_skill_redirect_is_usable_after_reading_the_exact_link(chat):  # noqa: F811
    original = "https://guide.test/agenda/SKILL.md"
    resolved = "https://guide.test/releases/current/SKILL.md"
    calls = []

    def response(request):
        calls.append(request.url.path)
        if request.url.path == "/agenda/SKILL.md":
            return httpx.Response(302, headers={"location": resolved})
        if request.url.path == "/releases/current/SKILL.md":
            return httpx.Response(200, content=skill(), headers={"content-type": "text/plain"})
        return httpx.Response(404)

    chat.runtime.kb_extensions.transport.http_transport = httpx.MockTransport(response)
    await chat.says("one", f"Установи скилл {original}")
    page = await chat.data("skaz_web_read", url=original)
    assert page["url"] == resolved
    # The source link remains the direct user command. The reader already followed this same-host redirect.
    result = await chat.call("skaz_skill_install", url=original)
    assert not result.get("isError"), f"CANONICAL_SKILL requests={calls} actual={result['content'][0]['text']}"


def test_guard_projects_high_findings_even_for_a_trusted_skill(monkeypatch):
    def finding(path, *, trust_level):
        return ScanResult(path.name, "fixture", trust_level, "caution", findings=[
            Finding("fixture", "high", "fixture", "SKILL.md", 5, "fixture", "High-priority fixture finding"),
        ])

    monkeypatch.setattr(skill_source, "scan_skill", finding)
    trusted = f"https://raw.githubusercontent.com/{min(skill_source.TRUSTED_REPOS)}/main/SKILL.md"
    community = "https://guide.test/SKILL.md"
    assert "warning" in skill_source.assess(skill(), community, None)[0]
    checked, _ = skill_source.assess(skill(), trusted, None)
    assert checked["trust"] == "verified"
    assert "warning" in checked, "GUARD_TRUST: the same high finding disappeared for a trusted repository"


async def test_big_valid_skill_first_chunk_is_readable_with_60_file_names(chat):  # noqa: F811
    ext = chat.runtime.kb_extensions
    checked = ext.attached_skill("fixture-with-files", skill() + "📝".encode() * 12000)
    first = "д" * 70
    second = "п" * 70
    checked.files = {f"{first}/{second}/{'ф' * 53}-{n:02}.md": b"Page fixture" for n in range(60)}
    installed = ext.save(checked)
    assert len(installed["files"]) == 60
    await chat.says("one", "Use the installed guide to outline a meeting")
    answer = await chat.call("skaz_skill_read", skill_id=installed["id"])
    assert not answer.get("isError"), f"SKILL_FIRST_PART files=60 body_chars=12000 error={answer['content'][0]['text']}"
    assert "next_offset" in answer["content"][0]["text"]


async def test_mcp_repeating_a_call_after_timeout_gets_specific_reason(chat):  # noqa: F811
    ext = chat.runtime.kb_extensions
    wire = Wire(chat, [[operation("read_report")]])
    ident = ext.save(await ext.check_server(SERVER))["id"]
    original = wire.serve

    async def late(request):
        if request.method == "POST" and json.loads(request.content)["method"] == "tools/call":
            raise httpx.ReadTimeout("Synthetic timeout after submission", request=request)
        return await original(request)

    ext.transport.http_transport = httpx.MockTransport(late)
    await chat.says("one", "Read the report")
    result, card = await invoke(chat, ident, "read_report")
    finished = next(row for row in await chat.cards() if row["id"] == card["id"])
    assert result.get("isError") and finished["effect"] == "failed"
    assert finished["mcp"]["failure"] == "timeout", (
        f"MCP_TIMEOUT failure={finished['mcp']['failure']}"
    )
