# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
import json

import pytest

from skaz.knowledge.errors import NameRejected
from skaz.knowledge.extensions.github import MAX_FILE, MAX_TOTAL, Entry, GitHub, Place, Skill
from skaz.knowledge.extensions.transport import Transport
from tests.knowledge.test_bb_setup import SERVER, SKILL, Chat, chat, client  # noqa: F401

from .test_extensions_install import skill


async def test_second_setup_in_the_same_chat_does_not_require_reading_the_same_own_skill(chat):  # noqa: F811
    directive = 'Read the skill "setup" with skaz_skill_read first'
    first = await chat.says("one", f"Установи скилл {SKILL}")
    assert directive in first
    response = await chat.call("skaz_skill_read", skill_id="setup")
    assert not response.get("isError")
    skill_text = response["content"][0]["text"]
    assert json.loads(skill_text)["skill_id"] == "setup"
    await chat.ends("one")
    second = await chat.says("two", f"Подключи MCP {SERVER}")
    assert directive not in second, (
        f"SETUP_REREAD directive_in_both=2 guide_reply_chars={len(skill_text)} "
        f"guide_reply_utf8={len(skill_text.encode())}"
    )


async def test_github_skill_respects_the_total_size_of_actual_downloaded_files(monkeypatch):
    github = GitHub(Transport())
    main = skill()
    entries = [Entry("brief/SKILL.md", len(main)), *[Entry(f"brief/ref-{i}.md", 10) for i in range(10)]]

    async def fetched(_at, path, *, limit=MAX_FILE):
        if path.endswith("SKILL.md"):
            return main
        return b"x" * limit

    monkeypatch.setattr(github, "text", fetched)
    files, left_out = await github.package(Place("sample", "library"), Skill("brief", "brief/SKILL.md"), entries)
    actual = sum(map(len, files.values()))
    assert actual <= MAX_TOTAL, f"GITHUB_TOTAL actual={actual} limit={MAX_TOTAL} retained={len(files)} left_out={left_out}"


async def test_skill_files_with_distinct_case_do_not_silently_overwrite_each_other(chat, tmp_path):  # noqa: F811
    (tmp_path / "CaseCheck").touch()
    if not (tmp_path / "casecheck").exists():
        pytest.skip("This profile uses a case-sensitive volume.")
    ext = chat.runtime.kb_extensions
    checked = ext.attached_skill("case-fixture", skill())
    checked.files = {"Guide.md": b"Uppercase guide.", "guide.md": b"Lowercase guide."}
    try:
        installed = ext.save(checked)
    except NameRejected:
        return
    texts = {name: ext.skill_text(installed["id"], name)[1] for name in checked.files}
    assert texts == {"Guide.md": "Uppercase guide.", "guide.md": "Lowercase guide."}, f"CASE_FILES {texts}"
