"""SKAZ's own folder with the installed skills: ``<profile>/data/skills/<name>/SKILL.md`` and its files."""
from __future__ import annotations

import os
import re
import shutil
import tempfile
import unicodedata
from collections.abc import Iterable, Mapping
from pathlib import Path

from ..errors import NameRejected, NotFound
from .consent import clean_text

FOLDER = "skills"
MAIN_FILE = "SKILL.md"


def safe_path(path: str) -> bool:
    """A relative path that stays inside the skill's folder on every system."""
    parts = path.split("/")
    return bool(parts) and len(path) <= 240 and not path.startswith("/") and all(
        part not in ("", ".", "..") and not re.search(r'[\\:*?"<>|\x00-\x1f]', part)
        and part.isprintable() and not part.endswith((" ", ".")) for part in parts)


def check_names(paths: Iterable[str]) -> None:
    """Check file identities on a case-insensitive, normalising volume before writing even a scan."""
    files: dict[str, str] = {}
    directories: dict[str, str] = {}
    for path in paths:
        if not safe_path(path):
            raise NameRejected("This skill has a file name that cannot be saved.")
        key = unicodedata.normalize("NFD", path.casefold())
        conflict = files.get(key) or directories.get(key)
        parent = key.rpartition("/")[0]
        while parent:
            conflict = conflict or files.get(parent)
            directories[parent] = path
            parent = parent.rpartition("/")[0]
        if conflict:
            raise NameRejected(
                f"Conflicting file names on macOS: {clean_text(conflict)} and {clean_text(path)}.")
        files[key] = path


def slug(name: str) -> str:
    plain = unicodedata.normalize("NFKC", name).casefold()
    return re.sub(r"[^\w]+", "-", plain).strip("-_")[:60] or "skill"


class SkillFolders:
    def __init__(self, data_dir: Path) -> None:
        self.root = data_dir / FOLDER

    def save(self, name: str, files: Mapping[str, bytes]) -> str:
        """All files or none. A second skill of the same name gets a number."""
        check_names(files)
        if MAIN_FILE not in files:
            raise NameRejected("This skill has a file name that cannot be saved.")
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.root.is_symlink():
            raise NameRejected("The skills folder is unavailable.")
        work = Path(tempfile.mkdtemp(prefix=".new-", dir=self.root))
        try:
            for path, content in files.items():
                target = work / path
                target.parent.mkdir(parents=True, exist_ok=True)
                # Never executable: the agent reads these files and nothing in SKAZ runs them.
                target.write_bytes(content)
                target.chmod(0o600)
            base = slug(name)
            for number in range(1, 1000):
                folder = base if number == 1 else f"{base}-{number}"
                if (self.root / folder).exists():
                    continue
                try:
                    work.rename(self.root / folder)
                except OSError:
                    continue
                return folder
            raise NameRejected("The skills folder already has too many skills with this name.")
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def _inside(self, folder: str, path: str) -> Path:
        if (not safe_path(folder) or "/" in folder or not safe_path(path)
                or self.root.is_symlink() or (self.root / folder).is_symlink()):
            raise NotFound("This skill has no such file.")
        target = (self.root / folder / path).resolve()
        if not target.is_relative_to((self.root / folder).resolve()) or not target.is_file():
            raise NotFound("This skill has no such file.")
        return target

    def read(self, folder: str, path: str) -> bytes:
        return self._inside(folder, path).read_bytes()

    def load(self, folder: str) -> dict[str, bytes]:
        """Everything in the folder, kept in memory while a removal can still be undone."""
        home = self.root / folder
        if not folder:
            return {}  # inline skills saved by older versions
        if not safe_path(folder) or "/" in folder or home.is_symlink() or self.root.is_symlink():
            raise NameRejected("The installed folder is unavailable.")

        def failed(error: OSError) -> None:
            if isinstance(error, FileNotFoundError) and error.filename == os.fspath(home):
                return  # The entire installation is gone. A failed subtree still aborts removal.
            raise error

        files: dict[str, bytes] = {}
        for root, subdirs, names in os.walk(home, onerror=failed):
            for name in (*subdirs, *names):
                if (Path(root) / name).is_symlink():
                    raise NameRejected("The installed folder contains a link and cannot be backed up.")
            for name in names:
                path = Path(root) / name
                if not path.is_file():
                    raise NameRejected("This file cannot be backed up.")
                files[path.relative_to(home).as_posix()] = path.read_bytes()
        # A missing main file will be restored from the saved instructions.
        check_names(files.keys() | {MAIN_FILE})
        return files

    def remove(self, folder: str) -> None:
        if folder and safe_path(folder) and "/" not in folder and not self.root.is_symlink():
            shutil.rmtree(self.root / folder, ignore_errors=True)
