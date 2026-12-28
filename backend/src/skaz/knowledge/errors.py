"""Domain errors with a plain-English message (the UI is English-only) and an HTTP status."""
from __future__ import annotations

import errno
import sqlite3

NAME_TAKEN = "An item with this name already exists. Choose another name."


def storage_failure(error: OSError | sqlite3.Error) -> str:
    """Only a public cause, never a filename, a driver message or application data."""
    if isinstance(error, sqlite3.Error):
        code = getattr(error, "sqlite_errorcode", 0) & 255
        full = code == sqlite3.SQLITE_FULL
        denied = code in (sqlite3.SQLITE_READONLY, sqlite3.SQLITE_PERM)
    else:
        full = error.errno in (errno.ENOSPC, errno.EDQUOT)
        denied = isinstance(error, PermissionError) or error.errno == errno.EROFS
    if full:
        return "There is not enough space on disk to save this change."
    if denied:
        return "Permission denied. SKAZ cannot write this change."
    return "SKAZ could not save the change because of a disk error."


class KnowledgeError(Exception):
    status_code = 400

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message


class NameRejected(KnowledgeError):
    status_code = 422


class NameTaken(KnowledgeError):
    status_code = 409

    def __init__(self, message: str = NAME_TAKEN) -> None:
        super().__init__(message)


class NotFound(KnowledgeError):
    status_code = 404


class ProtectedItem(KnowledgeError):
    status_code = 409


class FolderNotEmpty(KnowledgeError):
    status_code = 409

    def __init__(self, message: str = "This folder still has materials. Move or delete them first.") -> None:
        super().__init__(message)


class LibraryUnavailable(KnowledgeError):
    """The root is missing, unreadable, foreign or replaced. Never means "empty library"."""

    status_code = 503


class LibraryBusy(KnowledgeError):
    """Another library can't be opened while SKAZ records or processes in this one."""

    status_code = 409


class LibraryConflict(KnowledgeError):
    """The chosen place cannot hold a new library (foreign content, outside the sandbox)."""

    status_code = 409
