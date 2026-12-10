"""The packaged desktop owns foreground chat admission in bb mode."""

import os

BB_ENGINES = frozenset({"codex", "hermes", "opencode"})


def bb_desktop_mode() -> bool:
    return os.environ.get("SKAZ_AGENT_RUNTIME") == "bb"
