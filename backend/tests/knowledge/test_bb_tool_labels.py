"""Check the desktop activity catalog against the registered BB tools."""
import json
from pathlib import Path
from typing import Any

from skaz.knowledge.me.prompt import EDIT_TOOL


async def test_every_bb_activity_has_live_and_history_labels(kb_app: Any) -> None:
    # The Me graph may be disabled for this test profile.
    names = set(kb_app.state.runtime.kb_bb_mcp.server.registry.names) | {EDIT_TOOL}
    catalog = Path(__file__).resolve().parents[3] / "electron" / "bb" / "toolLabels.json"
    labels = json.loads(catalog.read_text(encoding="utf-8"))
    # Hermes plan calls update the plan strip only, never the activity list.
    assert "skaz_plan" in names and "skaz_plan" not in labels
    assert names == set(labels) | {"skaz_plan"}
    for name in labels:
        for state in ("running", "done"):
            label = labels[name][state]
            assert label.strip() and "skaz_" not in label, name
            assert label not in {"Tool", "Used a tool", "Agent activity"}, name
