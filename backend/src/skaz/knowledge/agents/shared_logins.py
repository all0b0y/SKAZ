"""The user's own Hermes and OpenCode, when the desktop app found sign-ins there.

``electron/bbSharedLogins.ts`` looks for them before BB starts and writes ``shared-logins.json``:
for Hermes the profile ``~/.hermes/profiles/skaz`` it made there, for OpenCode the user's database.
Chats (BB) and background work (this backend) must use the same ones, so the file is read again for
each command. Without it, or with a profile that is not SKAZ's, an agent stays on SKAZ's own folder.
"""
from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from ..install.system import Located, locate

SHARED_FILE = "shared-logins.json"
#: In a Hermes profile SKAZ made: ``{"profile": <the app's folder>}``.
OWNER_FILE = "skaz-profile.json"


@dataclass(frozen=True)
class SharedLogin:
    binary: Path
    #: Hermes: the profile folder (its ``HERMES_HOME``). OpenCode: the database file.
    path: Path

    def located(self) -> Located:
        found = locate(self.binary.name, {"PATH": str(self.binary.parent)})
        if found is not None and found.binary == self.binary:
            return found
        return Located(self.binary, os.pathsep.join((str(self.binary.parent), "/usr/bin", "/bin")))


def _read(path: Path) -> dict[str, object]:
    try:
        if path.is_symlink():
            return {}
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def owned_profile(path: Path, agents_dir: Path) -> bool:
    """``path`` is a Hermes profile that this SKAZ made for itself."""
    owner = _read(path / OWNER_FILE).get("profile")
    return isinstance(owner, str) and Path(owner).resolve() == agents_dir.resolve().parents[1]


def shared_login(agents_dir: Path, agent: Literal["hermes", "opencode"]) -> SharedLogin | None:
    row = _read(agents_dir / SHARED_FILE).get(agent)
    if not isinstance(row, dict):
        return None
    binary, path = row.get("binary"), row.get("path")
    if not isinstance(binary, str) or not isinstance(path, str):
        return None
    login = SharedLogin(Path(binary), Path(path))
    if not login.binary.is_absolute() or not login.path.is_absolute() or not login.binary.is_file():
        return None
    ready = owned_profile(login.path, agents_dir) if agent == "hermes" else login.path.is_file()
    return login if ready else None
