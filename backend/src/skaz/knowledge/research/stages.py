"""Operational rollback for independent stages. Never changes grants or tool policy."""

import os
from typing import Literal


def enabled(stage: Literal["PRESEARCH", "BALANCE", "RETRY", "DEEP", "VERIFY"]) -> bool:
    return os.environ.get(f"SKAZ_RESEARCH_{stage}", "1").casefold() not in {"0", "off", "false"}
