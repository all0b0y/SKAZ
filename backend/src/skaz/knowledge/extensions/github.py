"""Find a skill and its files in a public GitHub repository. No account and no git."""
from __future__ import annotations

import asyncio
import json
import re
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass, field, replace
from pathlib import PurePosixPath
from urllib.parse import quote, unquote, urlsplit

from ..errors import KnowledgeError, NameRejected
from .folders import MAIN_FILE, check_names, safe_path
from .transport import MAX_PACKET, AccessRefused, MissingAddress, Transport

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

    @property
    def branch(self) -> str:
        return quote(self.ref, safe="")

    def raw(self, path: str) -> str:
        return (f"https://raw.githubusercontent.com/{self.owner}/{self.repo}/"
                f"{quote(self.ref, safe='')}/{quote(path)}")

    def folder(self, path: str) -> str:
        return f"https://github.com/{self.owner}/{self.repo}/tree/{self.branch}/{quote(path)}".rstrip("/")

    def page(self, path: str) -> str:
        return f"https://github.com/{self.owner}/{self.repo}/blob/{self.branch}/{quote(path)}"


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
    if owner in (".", ".."):
        return None
    if len(parts) == 2 and host == "github.com":
        return Place(owner, repo)
    if host == "raw.githubusercontent.com":
        rest, file = parts[2:], True
    elif parts[2] in ("tree", "blob", "raw"):
        rest, file = parts[3:], parts[2] != "tree"
    else:
        return None
    if rest[:2] == ["refs", "heads"]:
        rest = rest[2:]
    if not rest or (file and len(rest) < 2):
        return None
    path = "/".join(rest[1:])
    if not safe_path(rest[0]) or (path and not safe_path(path)):
        return None
    return Place(owner, repo, rest[0], path, file)


@dataclass(frozen=True)
class Tree:
    entries: list[Entry]
    incomplete: bool = False


@dataclass
class TreeCache:
    """One answer, including unsuccessful probes and the origin of every cached byte."""

    items: dict[tuple[str, str], tuple[Tree | None, list[str]]] = field(default_factory=dict)
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)


INCOMPLETE = ("The GitHub file list is incomplete. Some files may be missing. "
              "Use a link to the exact skill folder.")


class GitHub:
    def __init__(self, transport: Transport, cache: TreeCache | None = None) -> None:
        self.transport = transport
        self.cache = cache or TreeCache()

    async def files(self, at: Place) -> Tree | None:
        key = at.home, at.ref
        async with self.cache.lock:
            if key in self.cache.items:
                tree, sources = self.cache.items[key]
                for url in sources:
                    await self.transport.check_url(url)
                return tree
            sources = []

            async def remember(url: str) -> None:
                await self.transport.check_url(url)
                sources.append(url)

            try:
                packet = await self.transport.guarded(remember).request(
                    f"https://api.github.com/repos/{at.owner}/{at.repo}/git/trees/{at.branch}?recursive=1",
                    headers={"Accept": "application/vnd.github+json"}, discover=True, limit=MAX_PACKET)
            except AccessRefused as error:
                raise GitHubBusy("GitHub did not list the files: the repository is private or too many "
                                 "requests came from this address. Try again later.") from error
            except MissingAddress:
                tree = None
            else:
                tree = _tree(packet.content)
            self.cache.items[key] = tree, sources
            return tree

    async def resolve(self, at: Place, *, probe: bool = True) -> tuple[Place, Tree]:
        """Only a literal link can move path components into the network request for a branch."""
        incomplete = False
        for _ in range(6):
            tree = await self.files(at)
            if tree is not None:
                incomplete |= tree.incomplete
                if (not at.path or any(row.path == at.path or
                                       (not at.file and row.path.startswith(at.path + "/"))
                                       for row in tree.entries)):
                    return at, tree
            first, _, tail = at.path.partition("/")
            if not probe or not first or (at.file and not tail):
                break
            at = replace(at, ref=at.ref + "/" + first, path=tail)
        if incomplete:
            raise NameRejected(INCOMPLETE)
        raise NameRejected("This repository has no such file or folder. Check the repository.")

    async def text(self, at: Place, path: str, *, limit: int = MAX_FILE) -> bytes:
        return (await self.transport.request(at.raw(path), limit=limit, discover=True)).content

    async def package(self, at: Place, skill: Skill,
                      entries: Sequence[Entry]) -> tuple[dict[str, bytes], int]:
        """``SKILL.md`` with its text files, and how many files were left out."""
        main = await self.text(at, skill.main, limit=128 * 1024)
        prefix = skill.folder + "/" if skill.folder else ""
        inside = [entry for entry in entries if entry.path.startswith(prefix) and entry.path != skill.main]
        check_names([MAIN_FILE, *(entry.path.removeprefix(prefix) for entry in inside)])
        if not prefix:
            words = main.decode("utf-8", errors="replace")
            inside = [entry for entry in inside
                      if entry.path.split("/")[0].casefold() in _OWN_FOLDERS or entry.path in words]
        # A nested SKILL.md is another skill. Its files are not part of this one.
        others = [entry.path.rpartition("/")[0] + "/" for entry in inside
                  if PurePosixPath(entry.path).name.casefold() == MAIN_FILE.casefold()]
        inside = [entry for entry in inside if not any(entry.path.startswith(home) for home in others)]
        chosen: list[Entry] = []
        for entry in sorted(inside, key=lambda item: (item.path.count("/"), item.path)):
            if (text_path(entry.path)
                    and len(chosen) < MAX_FILES and entry.size <= MAX_FILE):
                chosen.append(entry)
        gate = asyncio.Semaphore(6)

        async def fetch(entry: Entry) -> tuple[str, bytes] | None:
            async with gate:
                try:
                    content = await self.text(at, entry.path)
                    if not is_text(content):
                        return None
                except KnowledgeError:
                    return None  # one missing file does not cancel the skill, it is counted as left out
            return entry.path.removeprefix(prefix), content

        files = {MAIN_FILE: main}
        remaining = MAX_TOTAL - len(main)
        for item in await asyncio.gather(*map(fetch, chosen)):
            if item is not None and len(item[1]) <= remaining:
                files[item[0]] = item[1]
                remaining -= len(item[1])
        return files, len(inside) - (len(files) - 1)


def is_text(content: bytes) -> bool:
    try:
        return len(content) <= MAX_FILE and "\0" not in content.decode("utf-8")
    except UnicodeDecodeError:
        return False


def text_path(path: str) -> bool:
    return safe_path(path) and PurePosixPath(path).suffix.casefold() in _TEXT


def _tree(content: bytes) -> Tree:
    try:
        listing = json.loads(content)
        items = listing["tree"]
        if not isinstance(items, list) or not isinstance(listing.get("truncated", False), bool):
            raise ValueError
        entries = []
        for item in items:
            if item.get("type") != "blob":
                continue
            path = item["path"]
            if not isinstance(path, str) or not safe_path(path):
                continue
            entries.append(Entry(path, int(item.get("size") or 0)))
        return Tree(entries, listing.get("truncated", False))
    except (ValueError, KeyError, TypeError, AttributeError, OverflowError, RecursionError):
        raise NameRejected("GitHub returned an unreadable file list. Try again later.") from None


def skills_in(entries: Sequence[Entry], under: str = "") -> list[Skill]:
    """Every skill below a folder. Copies kept for other programs (``.claude/skills/x``) count once."""
    prefix = under + "/" if under else ""
    found: dict[str, Skill] = {}
    mains = [entry.path for entry in entries if entry.path.startswith(prefix)
             and PurePosixPath(entry.path).name.casefold() == MAIN_FILE.casefold()]
    for path in sorted(mains, key=lambda item: (item.startswith("."), item.count("/"), item)):
        folder = path.rpartition("/")[0]
        # Deduplicate a mirror under a hidden engine directory only.
        relative = re.sub(r"(^|/)\.[^/]+/(?=skills/)", r"\1", folder)
        found.setdefault(relative, Skill(folder, path))
    return list(found.values())


def choices(at: Place, skills: Sequence[Skill]) -> list[dict[str, str]]:
    labels = [item.folder.rpartition("/")[2] or at.repo for item in skills]
    counts = Counter(label.casefold() for label in labels)
    return [{"name": item.folder if counts[label.casefold()] > 1 else label,
             "url": at.folder(item.folder)}
            for item, label in zip(skills, labels, strict=True)]


def pick(at: Place, skills: Sequence[Skill]) -> Skill | None:
    """The one the address means. ``None`` = the user has to choose."""
    exact = next((item for item in skills if item.folder == at.path), None)
    return exact or (skills[0] if len(skills) == 1 else None)
