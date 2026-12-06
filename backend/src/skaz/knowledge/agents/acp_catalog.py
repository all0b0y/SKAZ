"""Local user approval of an exact executable and literal ACP arguments; no discovery runs it."""
from __future__ import annotations

import os
import re
import stat
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any

from ..errors import NameRejected, NameTaken, NotFound
from ..ids import new_id
from ..install.system import ElevationRefused, refuse_sudo

if TYPE_CHECKING:
    from .registry import SettingsStore

ACP_NAMES = {'pi': 'Pi', 'cursor': 'Cursor', 'omp': 'omp', 'grok': 'Grok Build'}
CUSTOM_ID = re.compile(r'acp-[a-f0-9]{12}')
KEY = 'agents.local_acp'
FORBIDDEN_PROGRAMS = frozenset({
    'sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'env', 'open', 'osascript',
})
MAX_CUSTOM = 32
MAX_EXECUTABLE = 256 * 1024 * 1024
MACH_O_MAGICS = frozenset(bytes.fromhex(value) for value in (
    'cffaedfe', 'feedfacf', 'cefaedfe', 'feedface', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca',
))


def _identity(path: Path) -> tuple[int, ...]:
    info = path.stat(follow_symlinks=False)
    if not stat.S_ISREG(info.st_mode) or not os.access(path, os.X_OK):
        raise OSError('Not an executable file')
    return _fingerprint(info)


def _fingerprint(info: os.stat_result) -> tuple[int, ...]:
    return info.st_dev, info.st_ino, info.st_mode, info.st_size, info.st_ctime_ns, info.st_mtime_ns


@dataclass(frozen=True)
class Command:
    executable: Path
    arguments: tuple[str, ...] = field(repr=False)
    identity: tuple[int, ...]

    def to_json(self) -> dict[str, Any]:
        return {'executable': str(self.executable), 'arguments': list(self.arguments),
                'identity': list(self.identity)}

    def stage(self, directory: Path) -> Path:
        """Launch the verified bytes, never reopen a user-writable path via exec after the check."""
        destination = directory / 'program'
        changed = 'The approved ACP executable changed. Revoke and approve it again.'
        with os.fdopen(os.open(self.executable, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as source:
            info = os.fstat(source.fileno())
            if _fingerprint(info) != self.identity or not stat.S_ISREG(info.st_mode):
                raise NameRejected(changed)
            _validate_native(info.st_size, source.read(4))
            source.seek(0)
            with destination.open('xb') as copy:
                # Bound the copy even if the original grows concurrently.
                remaining = info.st_size
                while remaining and (chunk := source.read(min(remaining, 1024 * 1024))):
                    copy.write(chunk)
                    remaining -= len(chunk)
                if remaining or _fingerprint(os.fstat(source.fileno())) != self.identity:
                    raise NameRejected(changed)
            destination.chmod(0o500)
        return destination


def _validate_native(size: int, header: bytes) -> None:
    if not 0 < size <= MAX_EXECUTABLE or header not in MACH_O_MAGICS:
        raise NameRejected('Use a native macOS ACP executable within the size limit, not a script.')


def _command(executable: str, arguments: list[str]) -> Command:
    path = Path(executable)
    if not path.is_absolute():
        raise NameRejected('Select an absolute executable path. SKAZ does not expand shell commands.')
    if any('\0' in part for part in (executable, *arguments)):
        raise NameRejected('ACP command arguments cannot contain NUL.')
    try:
        target = path.resolve(strict=True)
        fingerprint = _identity(target)
        refuse_sudo([str(path), str(target), *arguments])
    except (OSError, RuntimeError) as error:
        raise NameRejected('The selected ACP executable is missing or is not executable.') from error
    except ElevationRefused as error:
        raise NameRejected(str(error)) from error
    if path.name in FORBIDDEN_PROGRAMS or target.name in FORBIDDEN_PROGRAMS:
        raise NameRejected('Choose a direct ACP executable, not a shell or a general command launcher.')
    try:
        with os.fdopen(os.open(target, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as source:
            if _fingerprint(os.fstat(source.fileno())) != fingerprint:
                raise OSError('The selection changed')
            _validate_native(fingerprint[3], source.read(4))
    except OSError as error:
        raise NameRejected('The selected ACP executable changed or could not be opened.') from error
    return Command(target, tuple(arguments), fingerprint)


class LocalAcpCatalog:
    def __init__(self, settings: SettingsStore) -> None:
        self.settings = settings
        self._write = threading.Lock()

    def _entries(self) -> dict[str, Any]:
        raw = self.settings.get(KEY)
        if not isinstance(raw, dict):
            return {}
        return {key: value for key, value in raw.items() if isinstance(key, str)
                and (key in ACP_NAMES or CUSTOM_ID.fullmatch(key)) and isinstance(value, dict)}

    def names(self) -> dict[str, str]:
        return {**ACP_NAMES, **{key: row['name'] for key, row in self._entries().items()
                               if key not in ACP_NAMES and isinstance(row.get('name'), str)}}

    def register(self, name: str, executable: str, arguments: list[str], slot: str | None) -> str:
        label = name.strip()
        if not label or any(not c.isprintable() for c in label):
            raise NameRejected('Give the local ACP command a display name.')
        if slot is not None and slot not in ACP_NAMES:
            raise NameRejected('That built-in adapter does not take a local ACP override.')
        command = _command(executable, arguments)
        with self._write:
            entries = self._entries()
            if slot is not None and entries.get(slot, {}).get('command') is not None:
                raise NameTaken('Revoke the previous command before approving a different executable.')
            if slot is None and sum(key not in ACP_NAMES for key in entries) >= MAX_CUSTOM:
                raise NameRejected('This SKAZ profile has reached the local ACP registration limit.')
            ident = slot or new_id('acp')
            while slot is None and ident in entries:
                ident = new_id('acp')
            entries[ident] = {'name': ACP_NAMES.get(ident, label), 'command': command.to_json()}
            self.settings.set(KEY, entries)
        return ident

    def revoke(self, key: str) -> None:
        with self._write:
            entries = self._entries()
            if key not in entries and key not in ACP_NAMES:
                raise NotFound('Unknown local ACP agent.')
            if key in entries:
                entries[key] = {'name': entries[key]['name'], 'command': None}
                self.settings.set(KEY, entries)

    def load(self, key: str) -> Command | None:
        row = self._entries().get(key, {}).get('command')
        if not isinstance(row, dict):
            return None
        exe, argv, identity = row.get('executable'), row.get('arguments'), row.get('identity')
        if (not isinstance(exe, str) or not Path(exe).is_absolute() or not isinstance(argv, list)
                or not all(isinstance(arg, str) for arg in argv) or not isinstance(identity, list)
                or not all(isinstance(item, int) for item in identity)):
            return None  # damaged/unrecognized records are not launch authorization
        return Command(Path(exe), tuple(argv), tuple(identity))

    def verified(self, key: str) -> Command:
        command = self.load(key)
        if command is None:
            raise NameRejected('There is no approved ACP command. Approve an installed command first.')
        try:
            current = _identity(command.executable)
        except OSError as error:
            raise NameRejected('The approved ACP executable is missing. Approve it again.') from error
        if current != command.identity:
            raise NameRejected('The approved ACP executable changed. Revoke and approve it again.')
        return command
