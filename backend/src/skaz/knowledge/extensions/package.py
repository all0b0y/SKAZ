"""The desktop-only ZIP contract for one skill plus one declared MCP endpoint.

Read regular UTF-8 members into bounded memory. Never unpack into a directory, load
native skills or run a command from a package. A manifest is data, not consent.
"""
from __future__ import annotations

import io
import json
import re
import stat
import zlib
from dataclasses import dataclass
from zipfile import ZIP_DEFLATED, ZIP_STORED, BadZipFile, ZipFile

from ..errors import NameRejected
from .skill_source import MAX_SKILL
from .transport import address

MAX_ARCHIVE = 512 * 1024
MAX_TOTAL = 256 * 1024
MAX_FILES = 32
MAX_REF = 32 * 1024
MAX_MANIFEST = 4096
_PART = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}')


def reference_path(path: str) -> str:
    parts = path.split('/')
    if (len(path) > 250 or len(parts) < 2 or parts[0] != 'references'
            or any(not _PART.fullmatch(part) for part in parts)
            or not parts[-1].endswith(('.txt', '.md', '.json'))):
        raise NameRejected('Use a relative text file in the checked package’s references/ directory.')
    return path


@dataclass(frozen=True)
class Package:
    skill: bytes
    files: dict[str, str]
    recipient: str


def _unique(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in pairs:
        if key in result:
            raise NameRejected('The package manifest contains a duplicate field.')
        result[key] = value
    return result


def read_package(data: bytes) -> Package:
    if len(data) > MAX_ARCHIVE or not data.startswith(b'PK\x03\x04'):
        raise NameRejected('Provide a ZIP skill package of at most 512 KiB.')
    files: dict[str, str] = {}
    names: set[str] = set()
    root = b''
    manifest: object = None
    try:
        with ZipFile(io.BytesIO(data)) as archive:
            info = archive.infolist()
            if len(info) > MAX_FILES or sum(i.file_size for i in info) > MAX_TOTAL:
                raise NameRejected('The ZIP contains too many files or too much uncompressed data.')
            for entry in info:
                path = entry.filename
                key = path.rstrip('/').casefold()
                mode = stat.S_IFMT(entry.external_attr >> 16)
                if (entry.orig_filename != path or key in names or entry.flag_bits & 1
                        or entry.compress_type not in (ZIP_STORED, ZIP_DEFLATED)):
                    raise NameRejected('The ZIP contains an invalid, encrypted or duplicate entry.')
                names.add(key)
                if entry.is_dir():
                    parts = path[:-1].split('/')
                    if (mode not in (0, stat.S_IFDIR) or entry.file_size or parts[0] != 'references'
                            or len(path) > 250 or any(not _PART.fullmatch(p) for p in parts)):
                        raise NameRejected('Use regular package files and directories under references/.')
                    continue
                if mode not in (0, stat.S_IFREG):
                    raise NameRejected('The ZIP cannot contain links, devices or other non-regular files.')
                if path == 'SKILL.md':
                    limit = MAX_SKILL
                elif path == 'manifest.json':
                    limit = MAX_MANIFEST
                else:
                    reference_path(path)
                    limit = MAX_REF
                if not 0 < entry.file_size <= limit:
                    raise NameRejected('A package file is empty or over its size limit.')
                with archive.open(entry) as stream:
                    raw = stream.read(limit + 1)
                if len(raw) != entry.file_size or b'\0' in raw:
                    raise NameRejected('The ZIP contains an invalid text file.')
                decoded = raw.decode('utf-8-sig' if path in ('SKILL.md', 'manifest.json') else 'utf-8')
                if path == 'SKILL.md':
                    root = raw
                elif path == 'manifest.json':
                    manifest = json.loads(decoded, object_pairs_hook=_unique)
                else:
                    files[path] = decoded
    except (BadZipFile, ValueError, RuntimeError, EOFError, zlib.error) as error:
        raise NameRejected('Unreadable ZIP or manifest. Use regular UTF-8 text files.') from error
    if not root or not files:
        raise NameRejected('A package requires a root SKILL.md and at least one references/ text file.')
    if (not isinstance(manifest, dict) or set(manifest) != {'version', 'mcp'}
            or type(manifest['version']) is not int or manifest['version'] != 1):
        raise NameRejected('Package manifest.json requires version 1 and one MCP declaration.')
    mcp = manifest['mcp']
    if (not isinstance(mcp, dict) or set(mcp) != {'url'}
            or not isinstance(mcp['url'], str) or len(mcp['url']) > 4096):
        raise NameRejected('Declare exactly one MCP URL, not a command, in manifest.json.')
    return Package(root, files, address(mcp['url']))
