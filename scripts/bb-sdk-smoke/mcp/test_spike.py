import json
import subprocess
import time
from pathlib import Path

import httpx
import pytest
from fixture import (
    FIXTURE_PATH,
    GRANT_HEADER,
    Binding,
    create_fixture,
    remove_own_config,
    write_config,
)

PROBE = Path(__file__).with_name("probe-plugin.mjs")
FIRST = Binding("thread-a", "project-a", "host-a", "codex")
SECOND = Binding("thread-b", "project-b", "host-a", "acp-hermes-agent")
FRAGMENT_TOOL = "skaz_get_fragment"


def node_hook(directory, context, *, legacy=False):
    result = subprocess.run(
        ["node", str(PROBE)],
        input=json.dumps({"directory": str(directory), "context": context, "legacy": legacy}),
        capture_output=True,
        text=True,
        check=False,
        timeout=5,
    )
    assert result.returncode == 0, "fixture plugin process failed"
    return json.loads(result.stdout)


def context_for(binding):
    return {
        "thread": {"id": binding.thread_id},
        "project": {"id": binding.project_id},
        "host": {"id": binding.host_id},
        "environment": {"id": "disposable"},
        "provider": {"id": binding.provider_id},
    }


def test_hook_rejects_missing_apis_config_and_cross_binding(tmp_path):
    context = context_for(FIRST)
    assert node_hook(tmp_path, context) is None
    config = tmp_path / "fixture.json"
    config.write_text("malformed", encoding="utf-8")
    config.chmod(0o600)
    assert node_hook(tmp_path, context) is None
    with create_fixture(tmp_path, (FIRST, SECOND)) as fixture:
        write_config(tmp_path, fixture, 23456)
        assert node_hook(tmp_path, context, legacy=True) is None
        config.chmod(0o644)
        assert node_hook(tmp_path, context) is None
        config.chmod(0o600)
        source = tmp_path / "private-config"
        config.rename(source)
        config.symlink_to(source)
        assert node_hook(tmp_path, context) is None
        source.replace(config)
        for field in ("thread", "project", "host", "provider"):
            foreign = context | {field: {"id": "foreign"}}
            # Metadata is supplied by any API client and cannot restore a denied contribution.
            assert node_hook(tmp_path, foreign | {"pluginMetadata": context}) is None
        assert node_hook(tmp_path, context | {"environment": None}) is None


@pytest.mark.asyncio
async def test_real_skaz_mcp_checks_scope_revocation_and_rotation(tmp_path):
    async def rpc(http, binding, grant, method, params=None):
        headers = {GRANT_HEADER: grant} if grant else {}
        return await http.post(
            f"{FIXTURE_PATH}/{binding.thread_id}",
            headers=headers,
            json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}},
        )

    with create_fixture(tmp_path / "first", (FIRST, SECOND)) as fixture:
        write_config(tmp_path, fixture, 23456)
        first = node_hook(tmp_path, context_for(FIRST))[0]
        second = node_hook(tmp_path, context_for(SECOND))[0]
        assert first["name"] == "skaz"
        assert first["url"] == f"http://127.0.0.1:23456{FIXTURE_PATH}/{FIRST.thread_id}"
        assert set(first["headers"]) == {GRANT_HEADER}
        first_grant = first["headers"][GRANT_HEADER]
        second_grant = second["headers"][GRANT_HEADER]
        assert len(first_grant) == 64 and first_grant != second_grant
        assert first_grant == node_hook(tmp_path, context_for(FIRST))[0]["headers"][GRANT_HEADER]
        assert fixture.signing_key.hex() not in json.dumps(first)

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=fixture.app),
                                     base_url="http://127.0.0.1:23456") as http:
            init = await rpc(http, FIRST, first_grant, "initialize", {"protocolVersion": "2025-11-25"})
            assert init.status_code == 200
            listed = await rpc(http, FIRST, first_grant, "tools/list")
            assert [item["name"] for item in listed.json()["result"]["tools"]] == [FRAGMENT_TOOL]
            assert (await rpc(http, FIRST, None, "tools/list")).status_code == 401
            assert (await rpc(http, FIRST, "ab" * 32, "tools/list")).status_code == 401
            assert (await rpc(http, SECOND, first_grant, "tools/list")).status_code == 401
            assert (await rpc(http, FIRST, second_grant, "tools/list")).status_code == 401
            assert (await http.post("/kb/mcp", headers=first["headers"])).status_code == 404

            def read(material_id):
                return {"name": FRAGMENT_TOOL, "arguments": {"material_id": material_id, "seg": 1}}

            first_material = fixture.material_ids[FIRST.thread_id]
            other_material = fixture.material_ids[SECOND.thread_id]
            response = await rpc(http, FIRST, first_grant, "tools/call", read(first_material))
            result = response.json()["result"]
            text = result["content"][0]["text"]
            assert not result["isError"] and f"{first_material}:seg-1" in text and "00:00" in text
            assert first_grant not in text and fixture.signing_key.hex() not in text

            denied = await rpc(http, FIRST, first_grant, "tools/call", read(other_material))
            assert denied.json()["result"]["isError"]
            assert f"{other_material}:seg-1" not in denied.text
            assert (await rpc(http, SECOND, second_grant, "tools/list")).status_code == 200
            fixture.revoke(FIRST.thread_id)
            assert (await rpc(http, FIRST, first_grant, "tools/list")).status_code == 401
            assert (await rpc(http, SECOND, second_grant, "tools/list")).status_code == 200

    with create_fixture(tmp_path / "second", (FIRST, SECOND)) as restarted:
        write_config(tmp_path, restarted, 23457)
        fresh = node_hook(tmp_path, context_for(SECOND))[0]
        assert fresh["url"] == f"http://127.0.0.1:23457{FIXTURE_PATH}/{SECOND.thread_id}"
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=restarted.app),
                                     base_url="http://127.0.0.1:23457") as http:
            assert (await rpc(http, SECOND, second_grant, "tools/list")).status_code == 401
            assert (await rpc(http, SECOND, fresh["headers"][GRANT_HEADER], "tools/list")).status_code == 200
            restarted.expires_at = int(time.time()) - 1
            assert (await rpc(http, SECOND, fresh["headers"][GRANT_HEADER], "tools/list")).status_code == 401
            write_config(tmp_path, restarted, 23457)
            assert node_hook(tmp_path, context_for(SECOND)) is None


def test_fixture_exit_removes_own_config(tmp_path):
    with create_fixture(tmp_path, (FIRST,)) as fixture:
        old = write_config(tmp_path, fixture, 23456)
        current = write_config(tmp_path, fixture, 23457)
        config = tmp_path / "fixture.json"
        remove_own_config(tmp_path, old)
        assert config.exists()
        remove_own_config(tmp_path, current)
        assert not config.exists()
