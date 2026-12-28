# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
import time
from urllib.parse import urlsplit

import httpx
import pytest

from skaz.knowledge.errors import NameRejected
from skaz.knowledge.extensions.service import SkillChoice
from tests.knowledge.test_bb_setup import Chat, chat, client  # noqa: F401

REPO = "https://github.com/example-team/skill-library"


RAW = "https://raw.githubusercontent.com/example-team/skill-library"


TREE = "api.github.com/repos/example-team/skill-library/git/trees/"


def skill(name="Meeting notes", title="Keep the agenda concise."):
    return f"---\nname: {name}\ndescription: Creates a short meeting agenda\n---\n{title}\n".encode()


def fixture(chat: Chat, trees, *, pages=None, tree_options=None):
    """Only exact absolute paths in the fixture can return a body. Never use a real socket."""
    calls = []
    pages = pages or {}
    tree_options = tree_options or {}
    raw_prefix = urlsplit(RAW).path

    def serve(request):
        path = request.headers["host"] + request.url.path
        calls.append(path)
        if path.startswith(TREE):
            ref = path.removeprefix(TREE)
            result = trees.get(ref)
            if isinstance(result, int):
                return httpx.Response(result)
            if result is not None:
                rows = [{"path": name, "type": "blob", "size": len(data)} for name, data in result.items()]
                return httpx.Response(200, json={"tree": rows, **tree_options.get(ref, {})})
        for ref, entries in sorted(trees.items(), key=lambda item: -len(item[0])):
            prefix = "raw.githubusercontent.com" + raw_prefix + "/" + ref + "/"
            if path.startswith(prefix) and isinstance(entries, dict) and path.removeprefix(prefix) in entries:
                return httpx.Response(200, content=entries[path.removeprefix(prefix)],
                                      headers={"content-type": "text/plain"})
        if path in pages:
            body = pages[path]
            if isinstance(body, int):
                return httpx.Response(body)
            media = "text/html" if body.startswith(b"<") else "text/plain"
            return httpx.Response(200, content=body, headers={"content-type": media})
        return httpx.Response(404)

    chat.runtime.kb_extensions.transport.http_transport = httpx.MockTransport(serve)
    return calls


@pytest.mark.parametrize("url", [
    f"{REPO}/tree/feature/agenda/skills/notes",
    f"{REPO}/blob/feature/agenda/skills/notes/SKILL.md",
    f"{RAW}/refs/heads/feature/agenda/skills/notes/SKILL.md",
])
async def test_github_slash_branch_uses_the_correct_ref(chat, url):  # noqa: F811
    entries = {"skills/notes/SKILL.md": skill()}
    calls = fixture(chat, {"feature/agenda": entries})
    checked = None
    try:
        checked = await chat.runtime.kb_extensions.find_skill(url)
    except NameRejected as error:
        pytest.fail(f"SLASH_BRANCH {error.message} | requests={calls}", pytrace=False)
    assert checked is not None and checked.details["name"] == "Meeting notes"


async def test_github_same_folder_basename_can_be_two_different_skills(chat):  # noqa: F811
    fixture(chat, {"HEAD": {
        "finance/summary/SKILL.md": skill("Finance summary"),
        "support/summary/SKILL.md": skill("Support summary"),
    }})
    found = await chat.runtime.kb_extensions.find_skill(REPO)
    assert isinstance(found, SkillChoice), f"HOMONYM Found only {found.details['name']}"
    assert len(found.skills) == 2


async def test_github_empty_truncated_tree_reports_incomplete_listing(chat):  # noqa: F811
    fixture(chat, {"HEAD": {}}, tree_options={"HEAD": {"truncated": True}})
    with pytest.raises(NameRejected, match=r"(?i)(incomplete|truncated|частич)"):
        await chat.runtime.kb_extensions.find_skill(REPO)


async def test_github_repeat_root_link_does_not_download_a_saved_skill(chat):  # noqa: F811
    calls = fixture(chat, {"HEAD": {
        "skills/meeting/SKILL.md": skill(), "skills/meeting/references/guide.md": b"Sample table\n",
    }})
    await chat.says("one", f"Установи скилл {REPO}")
    first = await chat.data("skaz_skill_install", url=REPO)
    assert first["status"] == "ok"
    first_count = len(calls)
    await chat.ends("one")
    await chat.says("two", f"Установи скилл {REPO}")
    started = time.perf_counter()
    again = await chat.data("skaz_skill_install", url=REPO)
    elapsed = (time.perf_counter() - started) * 1000
    repeat_count = len(calls) - first_count
    assert again == {"status": "already_added", "id": first["id"], "active": True}
    assert not await chat.cards()
    assert repeat_count == 0, f"REPEAT_SKILL first={first_count} repeat={repeat_count} ms={elapsed:.2f}"


async def test_local_skill_folder_keeps_its_companion_files(chat, tmp_path):  # noqa: F811
    home = tmp_path / "План урока"
    home.mkdir()
    main = home / "SKILL.md"
    main.write_bytes(skill("План урока"))
    (home / "guide.md").write_text("Пример из папки", encoding="utf-8")
    ext = chat.runtime.kb_extensions
    check = await ext.check_desktop("skill", home.as_uri())
    installed = await ext.add(home.as_uri(), check["check_id"], acknowledge=False)
    assert "guide.md" in installed["files"], f"LOCAL_FOLDER installed files={installed['files']}"


async def test_failed_skill_removal_keeps_catalog_and_folder(chat, monkeypatch):  # noqa: F811
    ext = chat.runtime.kb_extensions
    checked = ext.attached_skill("fixture", skill())
    item = ext.save(checked)
    folder = ext.folders.root / item["folder"]

    def io_error(_folder):
        raise OSError("fixture cannot read a companion file during removal")

    monkeypatch.setattr(ext.folders, "load", io_error)
    with pytest.raises(OSError, match="fixture cannot read"):
        await ext.remove_for_paper(item["id"])
    assert folder.is_dir()
    assert ext.find("skill", checked.url) is not None, "REMOVE_IO: folder remains, SQLite row is gone"
