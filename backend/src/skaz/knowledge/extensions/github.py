"""Find a skill and its files in a public GitHub repository. No account and no git."""
from __future__ import annotations

import asyncio
import json
import re
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import PurePosixPath
from urllib.parse import quote, unquote, urlsplit

from ..errors import KnowledgeError, NameRejected
from .folders import MAIN_FILE, safe_path
from .transport import MAX_PACKET, AccessRefused, Transport

MAX_FILES = 60
MAX_FILE = 256 * 1024
MAX_TOTAL = 2 * 1024 * 1024
_NAME = re.compile(r"[A-Za-z0-9_.-]{1,100}")
_TEXT = frozenset({
    ".md", ".mdx", ".txt", ".rst", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".csv", ".tsv", ".xml",
    ".html", ".css", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".sh", ".rb", ".go", ".rs", ".sql",
    ".tex", ".bib", ".tmpl", ".template", ".j2", ".svg", ".ini", ".cfg", ".r", ".swift", ".kt", ".java",
})
#: Folders a skill keeps its own files in. They matter only when the skill is the whole repository.
_OWN_FOLDERS = frozenset({
    "references", "reference", "scripts", "assets", "templates", "examples", "resources", "rules", "prompts",
})


class GitHubBusy(NameRejected):
    """GitHub answers 60 requests an hour without an account. The files themselves are not limited."""


@dataclass(frozen=True)
class Place:
    """An address on GitHub, taken apart."""

    owner: str
    repo: str
    ref: str = "HEAD"
    path: str = ""
    file: bool = False

    @property
    def home(self) -> str:
        return f"{self.owner}/{self.repo}".casefold()

    def raw(self, path: str) -> str:
        return (f"https://raw.githubusercontent.com/{self.owner}/{self.repo}/"
                f"{quote(self.ref, safe='')}/{quote(path)}")

    def folder(self, path: str) -> str:
        return f"https://github.com/{self.owner}/{self.repo}/tree/{self.ref}/{quote(path)}".rstrip("/")

    def page(self, path: str) -> str:
        return f"https://github.com/{self.owner}/{self.repo}/blob/{self.ref}/{quote(path)}"


@dataclass(frozen=True)
class Entry:
    path: str
    size: int


@dataclass(frozen=True)
class Skill:
    """Where one skill sits: the folder of its ``SKILL.md`` inside the repository."""

    folder: str
    main: str


def place(url: str) -> Place | None:
    """``None`` for anything that is not a repository, a folder or a file on GitHub."""
    try:
        parsed = urlsplit(url)
    except ValueError:
        return None
    parts = [unquote(part) for part in parsed.path.strip("/").split("/") if part]
    host = (parsed.hostname or "").removeprefix("www.")
    if parsed.scheme != "https" or host not in ("github.com", "raw.githubusercontent.com") or len(parts) < 2:
        return None
    owner, repo = parts[0], parts[1].removesuffix(".git")
    if not _NAME.fullmatch(owner) or not _NAME.fullmatch(repo) or repo in (".", ".."):
        return None
    if host == "raw.githubusercontent.com":
        rest = parts[2:]
        if rest[:2] == ["refs", "heads"]:
            rest = rest[2:]
        found = Place(owner, repo, rest[0], "/".join(rest[1:]), True) if len(rest) >= 2 else None
    elif len(parts) == 2:
        found = Place(owner, repo)
    elif parts[2] in ("tree", "blob", "raw") and len(parts) >= 4:
        path = "/".join(parts[4:])
        found = Place(owner, repo, parts[3], path, parts[2] != "tree" and bool(path))
    else:
        return None
    if found is None or (found.path and not safe_path(found.path)) or not _NAME.fullmatch(found.ref):
        return None
    return found


class GitHub:
    def __init__(self, transport: Transport) -> None:
        self.transport = transport

    async def files(self, at: Place) -> list[Entry]:
        try:
            packet = await self.transport.request(
                f"https://api.github.com/repos/{at.owner}/{at.repo}/git/trees/"
                f"{quote(at.ref, safe='')}?recursive=1",
                headers={"Accept": "application/vnd.github+json"}, discover=True, limit=MAX_PACKET)
        except AccessRefused as error:
            raise GitHubBusy("GitHub did not list the files: the repository is private or too many requests "
                             "came from this address in the last hour. Try again later.") from error
        try:
            listing = json.loads(packet.content)["tree"]
            return [Entry(str(item["path"]), int(item.get("size") or 0)) for item in listing
                    if item.get("type") == "blob"]
        except (ValueError, KeyError, TypeError, AttributeError) as error:
            raise NameRejected("GitHub returned an unreadable file list. Try again later.") from error

    async def text(self, at: Place, path: str, *, limit: int = MAX_FILE) -> bytes:
        return (await self.transport.request(at.raw(path), limit=limit)).content

    async def package(self, at: Place, skill: Skill,
                      entries: Sequence[Entry]) -> tuple[dict[str, bytes], int]:
        """``SKILL.md`` with its text files, and how many files were left out."""
        main = await self.text(at, skill.main, limit=128 * 1024)
        prefix = skill.folder + "/" if skill.folder else ""
        inside = [entry for entry in entries if entry.path.startswith(prefix) and entry.path != skill.main]
        if not prefix:
            words = main.decode("utf-8", errors="replace")
            inside = [entry for entry in inside
                      if entry.path.split("/")[0].casefold() in _OWN_FOLDERS or entry.path in words]
        # A nested SKILL.md is another skill. Its files are not part of this one.
        others = [entry.path.rpartition("/")[0] + "/" for entry in inside
                  if PurePosixPath(entry.path).name.casefold() == MAIN_FILE.casefold()]
        inside = [entry for entry in inside if not any(entry.path.startswith(home) for home in others)]
        chosen: list[Entry] = []
        total = len(main)
        for entry in sorted(inside, key=lambda item: (item.path.count("/"), item.path)):
            if (PurePosixPath(entry.path).suffix.casefold() in _TEXT and safe_path(entry.path)
                    and len(chosen) < MAX_FILES and entry.size <= MAX_FILE
                    and total + entry.size <= MAX_TOTAL):
                chosen.append(entry)
                total += entry.size
        gate = asyncio.Semaphore(6)

        async def fetch(entry: Entry) -> tuple[str, bytes] | None:
            async with gate:
                try:
                    content = await self.text(at, entry.path)
                    content.decode("utf-8")
                except (KnowledgeError, UnicodeDecodeError):
                    return None  # one missing file does not cancel the skill, it is counted as left out
            return entry.path.removeprefix(prefix), content

        got = [item for item in await asyncio.gather(*map(fetch, chosen)) if item is not None]
        return {MAIN_FILE: main, **dict(got)}, len(inside) - len(got)


def skills_in(entries: Sequence[Entry], under: str = "") -> list[Skill]:
    """Every skill below a folder. Copies kept for other programs (``.claude/skills/x``) count once."""
    prefix = under + "/" if under else ""
    found: dict[str, Skill] = {}
    mains = [entry.path for entry in entries if entry.path.startswith(prefix)
             and PurePosixPath(entry.path).name.casefold() == MAIN_FILE.casefold()]
    for path in sorted(mains, key=lambda item: (item.startswith("."), item.count("/"), item)):
        folder = path.rpartition("/")[0]
        found.setdefault(PurePosixPath(folder).name.casefold(), Skill(folder, path))
    return list(found.values())


def pick(at: Place, skills: Sequence[Skill]) -> Skill | None:
    """The one the address means. ``None`` = the user has to choose."""
    exact = next((item for item in skills if item.folder == at.path), None)
    return exact or (skills[0] if len(skills) == 1 else None)
