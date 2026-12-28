"""Read one explicitly chosen Agent Workspace file for Electron's native save dialog."""
from __future__ import annotations

import os
import stat
import sys
from contextlib import ExitStack
from pathlib import Path

from pydantic import Field

from .bb_bindings import BbBindingConflict, BbChatBindings
from .bb_models import BbThread

MAX_ARTIFACT_BYTES = 8 * 1024 * 1024


class BbArtifactRead(BbThread):
    workspace: str = Field(min_length=1, max_length=4096)
    relative_path: str = Field(min_length=1, max_length=4096)


def _read_workspace_file_windows(workspace: Path, parts: list[str]) -> bytes:
    current = workspace
    if current.is_symlink():
        raise ValueError("Invalid workspace path.")
    for part in parts[:-1]:
        current = current / part
        if current.is_symlink():
            raise ValueError("Invalid workspace path.")
    target = current / parts[-1]
    if target.is_symlink():
        raise ValueError("Invalid workspace path.")
    resolved_root = workspace.resolve()
    resolved_target = target.resolve()
    if not resolved_target.is_relative_to(resolved_root):
        raise ValueError("Invalid workspace path.")
    before = target.stat()
    if not stat.S_ISREG(before.st_mode) or before.st_size > MAX_ARTIFACT_BYTES:
        raise ValueError("Select a regular file of at most 8 MiB.")
    with target.open("rb") as selected:
        data = selected.read(MAX_ARTIFACT_BYTES + 1)
    after = target.stat()
    if len(data) != before.st_size or (after.st_size, after.st_mtime_ns, after.st_ctime_ns) != (
        before.st_size, before.st_mtime_ns, before.st_ctime_ns,
    ):
        raise ValueError("The selected file changed while reading.")
    return data


def read_workspace_file(workspace: Path, relative: str) -> bytes:
    """Use anchored descriptors so moved or replaced parent directories cannot redirect a read."""
    parts = relative.split("/")
    if not workspace.is_absolute() or any(part in ("", ".", "..") or "\x00" in part for part in parts):
        raise ValueError("Invalid workspace path.")
    if sys.platform == "win32":
        return _read_workspace_file_windows(workspace, parts)
    open_directory = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
    with ExitStack() as resources:
        parent = os.open("/", open_directory)
        resources.callback(os.close, parent)
        for part in (*workspace.parts[1:], *parts[:-1]):
            parent = os.open(part, open_directory, dir_fd=parent)
            resources.callback(os.close, parent)
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        resources.callback(os.close, fd)
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or before.st_size > MAX_ARTIFACT_BYTES:
            raise ValueError("Select a regular file of at most 8 MiB.")
        with os.fdopen(fd, "rb", closefd=False) as selected:
            data = selected.read(MAX_ARTIFACT_BYTES + 1)
        after = os.fstat(fd)
        if len(data) != before.st_size or (after.st_size, after.st_mtime_ns, after.st_ctime_ns) != (
            before.st_size, before.st_mtime_ns, before.st_ctime_ns,
        ):
            raise ValueError("The selected file changed while reading.")
        return data


def read_artifact(bindings: BbChatBindings, request: BbArtifactRead) -> bytes:
    with bindings.kb.db.read() as connection:
        before = bindings.resolve(connection, request)
    data = read_workspace_file(Path(request.workspace), request.relative_path)
    with bindings.kb.db.read() as connection:
        if bindings.resolve(connection, request).grant_revision != before.grant_revision:
            raise BbBindingConflict("BB_SCOPE_CHANGED")
    return data
