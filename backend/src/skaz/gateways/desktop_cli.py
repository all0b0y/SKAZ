"""Desktop agents use this profile's installation or its explicit executable selection."""
from __future__ import annotations

import os
import stat
import sys
from pathlib import Path


def _owned_directory(directory: Path) -> bool:
    try:
        info = directory.lstat()
        return stat.S_ISDIR(info.st_mode) and (not hasattr(os, "getuid") or info.st_uid == os.getuid())
    except OSError:
        return False


def desktop_binary(data: Path, name: str) -> Path | None:
    """Match Electron's private installations and path-specific installed-cli permissions."""
    if name not in ("codex", "hermes", "opencode") or not data.is_absolute():
        return None
    names = [name]
    if sys.platform == "win32":
        names = [f"{name}.exe", f"{name}.cmd"]
        if name == "opencode":
            names.append("opencode-cli.exe")
    tools = data.parent / "bb-provider-tools"
    agents = data / "agents"
    marker = agents / "installed-cli" / name
    try:
        if data.is_symlink():
            return None
        if _owned_directory(tools) and _owned_directory(tools / "bin"):
            for filename in names:
                private = tools / "bin" / filename
                # Private npm and Hermes launchers can link to an install inside this profile.
                if (private.is_file() and private.resolve().is_relative_to(tools.resolve())
                        and os.access(private, os.X_OK)):
                    return private
        owner = os.getuid() if hasattr(os, "getuid") else None
        if not all(_owned_directory(path) for path in (data, agents, marker.parent)):
            return None
        info = marker.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 8192
                or (owner is not None and info.st_uid != owner)):
            return None
        selected = marker.read_text(encoding="utf-8")
        binary = Path(selected)
        if (not binary.is_absolute() or binary.name not in names or os.path.normpath(selected) != selected
                or any(char in selected for char in "\r\n\0")
                or binary.parent in (tools / "accounts", tools / "bin")):
            return None
        if binary.is_file() and os.access(binary, os.X_OK):
            return binary
    except (OSError, RuntimeError, ValueError):
        return None
    return None
