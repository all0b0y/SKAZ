"""SKAZ's own folder with the installed skills: ``<profile>/data/skills/<name>/SKILL.md`` and its files."""
from __future__ import annotations

import re
import shutil
import tempfile
import unicodedata
from collections.abc import Mapping
from pathlib import Path, PurePosixPath

from ..errors import NameRejected, NotFound

FOLDER = "skills"
MAIN_FILE = "SKILL.md"


def safe_path(path: str) -> bool:
    """A relative path that stays inside the skill's folder on every system."""
    parts = PurePosixPath(path).parts
    return bool(parts) and len(path) <= 240 and not path.startswith("/") and all(
        part not in ("", ".", "..") and not re.search(r'[\\:*?"<>|\x00-\x1f]', part)
        and not part.endswith((" ", ".")) for part in parts)


def slug(name: str) -> str:
    plain = unicodedata.normalize("NFKC", name).casefold()
    return re.sub(r"[^\w]+", "-", plain).strip("-_")[:60] or "skill"


class SkillFolders:
    def __init__(self, data_dir: Path) -> None:
        self.root = data_dir / FOLDER

    def save(self, name: str, files: Mapping[str, bytes]) -> str:
        """All files or none. A second skill of the same name gets a number."""
        if MAIN_FILE not in files or not all(safe_path(path) for path in files):
            raise NameRejected("This skill has a file name that cannot be saved.")
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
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
        if not safe_path(folder) or "/" in folder or not safe_path(path):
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
        if not folder or not safe_path(folder) or not home.is_dir():
            return {}
        return {path.relative_to(home).as_posix(): path.read_bytes()
                for path in sorted(home.rglob("*")) if path.is_file() and not path.is_symlink()}

    def remove(self, folder: str) -> None:
        if folder and safe_path(folder) and "/" not in folder:
            shutil.rmtree(self.root / folder, ignore_errors=True)
