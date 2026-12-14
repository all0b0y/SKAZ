"""A quiet event still belongs in the feed. Only the unread alert is suppressed."""

from __future__ import annotations

from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel, ConfigDict, StrictBool

if TYPE_CHECKING:
    from ..store.repositories import SettingsRepository

NotifyKind = Literal["decisions", "materials_ready", "connections", "exports"]
DEFAULTS: dict[NotifyKind, bool] = {
    "decisions": True, "materials_ready": True, "connections": False, "exports": True,
}
KINDS: dict[str, NotifyKind] = {
    "material_ready": "materials_ready", "connections_found": "connections",
    "export_done": "exports", "export_failed": "exports",
}


class KbNotifyRule(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: NotifyKind
    on: StrictBool


class KbNotifyRules(BaseModel):
    rules: list[KbNotifyRule]


def enabled(settings: SettingsRepository, kind: NotifyKind) -> bool:
    return bool(settings.get(f"notify.{kind}", DEFAULTS[kind]))


def alerts(settings: SettingsRepository, event: str, requires_action: bool) -> bool:
    kind: NotifyKind | None = "decisions" if requires_action else KINDS.get(event)
    return kind is None or enabled(settings, kind)


def rules(settings: SettingsRepository, update: KbNotifyRule | None = None) -> KbNotifyRules:
    if update is not None:
        settings.set(f"notify.{update.kind}", update.on)
    return KbNotifyRules(rules=[KbNotifyRule(kind=k, on=enabled(settings, k)) for k in DEFAULTS])
