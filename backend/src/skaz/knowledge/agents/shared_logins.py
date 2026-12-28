"""Summarise old shared-login settings for the migration notice, without using any stored paths."""
from __future__ import annotations

import json
from pathlib import Path


def legacy_shared_agents(agents_dir: Path) -> list[str]:
    """Only agent names leave this profile. Installation discovery is independent of the old marker."""
    marker = agents_dir / "shared-logins.json"
    try:
        if agents_dir.is_symlink() or marker.is_symlink() or not marker.is_file():
            return []
        data = json.loads(marker.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    if not isinstance(data, dict):
        return []
    return [name for name in ("hermes", "opencode") if isinstance(data.get(name), dict)]
