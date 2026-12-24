"""Read the exact files of a skill. The Hermes scan describes them, the user decides."""

from __future__ import annotations

import hashlib
from collections.abc import Mapping
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any
from urllib.parse import urlsplit

import yaml  # type: ignore[import-untyped]
from yaml.nodes import MappingNode, ScalarNode  # type: ignore[import-untyped]

from ..errors import NameRejected
from .hermes_guard.skills_guard import TRUSTED_REPOS, scan_skill, should_allow_install
from .transport import address, local

MAX_SKILL = 128 * 1024
_ORDER = {"critical": 0, "high": 1}


def direct_url(url: str) -> str:
    """The address of one instruction file that is not on GitHub."""
    parsed = urlsplit(address(url))
    if parsed.scheme != "https" or local(url):
        raise NameRejected("Use an HTTPS skill source or attach SKILL.md in this chat.")
    return url


def trusted_repo(url: str) -> bool:
    parsed = urlsplit(url)
    parts = parsed.path.strip("/").split("/")
    return (
        parsed.netloc == "raw.githubusercontent.com"
        and len(parts) >= 4
        and parts[2] in {"main", "master", "HEAD"}
        and "/".join(parts[:2]) in TRUSTED_REPOS
        and all(part not in {"", ".", ".."} and "%" not in part for part in parts)
    )


def _scan(raw: bytes, files: Mapping[str, bytes], *, trusted: bool) -> list[str]:
    """What the scan found, worst first. It informs the user's decision and never makes it."""
    with TemporaryDirectory(prefix="skaz-skill-") as directory:
        for name, content in {**files, "SKILL.md": raw}.items():
            target = Path(directory, name)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
        result = scan_skill(Path(directory), trust_level="trusted" if trusted else "community")
    if should_allow_install(result)[0]:
        return []
    serious = sorted((item for item in result.findings if item.severity in _ORDER),
                     key=lambda item: _ORDER[item.severity])
    return list(dict.fromkeys(f"{item.file}, line {item.line}: {item.description}" for item in serious))[:3]


def assess(raw: bytes, source: str, pin: dict[str, str] | None,
           files: Mapping[str, bytes] | None = None) -> tuple[dict[str, Any], str]:
    digest = hashlib.sha256(raw).hexdigest()
    if pin and digest != pin["sha256"]:
        raise NameRejected("The downloaded skill does not match the approved version.")
    if not raw or len(raw) > MAX_SKILL or b"\0" in raw:
        raise NameRejected("Provide a UTF-8 SKILL.md of at most 128 KiB.")
    try:
        instructions = raw.decode("utf-8-sig")
    except UnicodeDecodeError as error:
        raise NameRejected("A skill must contain UTF-8 instructions.") from error
    lines = instructions.splitlines()
    if instructions.lstrip()[:200].casefold().startswith(("<!doctype", "<html")):
        raise NameRejected("This is a web page, not a skill. Find the GitHub or SKILL.md link on it.")
    if not lines or lines[0] != "---" or "---" not in lines[1:]:
        raise NameRejected("SKILL.md needs name and description in its frontmatter.")
    end = lines.index("---", 1)
    if not any(line.strip() for line in lines[end + 1 :]):
        raise NameRejected("SKILL.md has no instructions.")
    try:
        front = yaml.compose("\n".join(lines[1:end]), Loader=yaml.BaseLoader)
    except (yaml.YAMLError, RecursionError) as error:
        raise NameRejected("Unreadable SKILL.md frontmatter.") from error
    fields = (
        {k.value: v.value for k, v in front.value if isinstance(k, ScalarNode) and isinstance(v, ScalarNode)}
        if isinstance(front, MappingNode)
        else {}
    )
    if not all(fields.get(key, "").strip() for key in ("name", "description")):
        raise NameRejected("SKILL.md needs a name and a description.")
    trusted = bool(pin) or trusted_repo(source)
    findings = _scan(raw, files or {}, trusted=trusted)
    return {
        "kind": "skill",
        "name": pin["name"] if pin else fields["name"][:200],
        "description": fields["description"].strip()[:600],
        "recipient": source,
        "trust": "verified" if trusted else "unverified",
        "publisher": pin["publisher"] if pin else urlsplit(source).hostname or "Chat attachment",
        "version": pin["version"] if pin else fields.get("version", digest[:12])[:80],
        "sha256": digest,
        "tools": [],
        **({"warning": "Look at this before installing. " + "; ".join(findings) + "."} if findings else {}),
    }, instructions
