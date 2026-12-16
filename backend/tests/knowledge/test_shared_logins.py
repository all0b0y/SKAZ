"""The user's own Hermes and OpenCode sign-ins (``agents/shared_logins.py``)."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from skaz.knowledge.agents.hermes import HermesEngine
from skaz.knowledge.agents.hermes_delivery import _logout, _prepare
from skaz.knowledge.agents.opencode import OpenCodeEngine

HERMES = """#!/bin/sh
echo "$HERMES_HOME $*" >> "{log}"
[ "$*" = "auth remove nous own" ] && touch "{log}.removed"
case "$HERMES_HOME" in
  */profiles/skaz) echo "nous (1 credentials):"
    [ -e "{log}.removed" ] || echo "  #1  me                   oauth   id={ident} priority=0 device_code";;
  *) echo "nous (1 credentials):"
    echo "  #1  me                   oauth   id=main priority=0 device_code";;
esac
"""


def _share(tmp_path: Path, *, ident: str = "main") -> tuple[Path, Path, Path]:
    data, user = tmp_path / "app" / "data", tmp_path / "home"
    profile = user / ".hermes" / "profiles" / "skaz"
    database = user / ".local" / "share" / "opencode" / "opencode.db"
    binaries = user / "bin"
    for folder in (data / "agents", profile, database.parent, binaries):
        folder.mkdir(parents=True)
    database.touch()
    (profile / "skaz-profile.json").write_text(json.dumps({"profile": str(data.parent)}))
    log = tmp_path / "log"
    for name in ("hermes", "opencode"):
        (binaries / name).write_text(HERMES.format(log=log, ident=ident))
        (binaries / name).chmod(0o755)
    (data / "agents" / "shared-logins.json").write_text(json.dumps({
        "hermes": {"binary": str(binaries / "hermes"), "path": str(profile)},
        "opencode": {"binary": str(binaries / "opencode"), "path": str(database)},
    }))
    return data, profile, database


def test_both_agents_run_the_users_program_with_the_users_sign_ins(tmp_path: Path) -> None:
    data, profile, database = _share(tmp_path)
    hermes = HermesEngine(data, user_home=tmp_path / "home", first_run_gate=True)
    located = hermes._locate("hermes")
    assert located is not None and located.binary == tmp_path / "home" / "bin" / "hermes"
    assert hermes.environment(located)["HERMES_HOME"] == str(profile)
    assert hermes.checked()
    _prepare(hermes)
    assert not (profile / "installs").exists()

    opencode = OpenCodeEngine(data, user_home=tmp_path / "home")
    located = opencode._locate("opencode")
    assert located is not None and located.binary == tmp_path / "home" / "bin" / "opencode"
    env = opencode.environment(located)
    assert env["OPENCODE_DB"] == str(database)
    assert env["XDG_CONFIG_HOME"].startswith(str(data))


def test_a_profile_of_someone_else_is_never_used(tmp_path: Path) -> None:
    data, profile, database = _share(tmp_path)
    (profile / "skaz-profile.json").write_text(json.dumps({"profile": str(tmp_path / "other")}))
    database.unlink()
    hermes = HermesEngine(data, user_home=tmp_path / "home")
    assert hermes.home == (data / "agents" / "hermes-home").resolve()
    assert OpenCodeEngine(data, user_home=tmp_path / "home").shared is None


@pytest.mark.parametrize(("ident", "removed"), [("main", False), ("own", True)])
async def test_removing_an_account_never_signs_the_user_out(
    tmp_path: Path, ident: str, removed: bool,
) -> None:
    data, _, _ = _share(tmp_path, ident=ident)
    await _logout(HermesEngine(data, user_home=tmp_path / "home"), "nous")
    assert ("auth remove" in (tmp_path / "log").read_text()) is removed
    await OpenCodeEngine(data, user_home=tmp_path / "home").logout_provider("openai")
    assert "auth logout" not in (tmp_path / "log").read_text()
