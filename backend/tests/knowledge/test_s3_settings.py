"""``/kb/settings/{health,keys,speech,privacy,about}`` over the existing stores (area S3).

Provider key checks and agents are fakes at the external edge (FakeHttp,
fake engines with a fake installer): no network, no real CLI, no download.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Iterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest

from skaz import asr_providers
from skaz.app import create_app
from skaz.config import AppConfig
from skaz.knowledge.agents.engine import EngineStatus
from skaz.knowledge.agents.fake import FakeEngine
from skaz.knowledge.agents.hub import build_agents_hub
from skaz.knowledge.science.openalex import KNOWN_WORK
from skaz.local_models import DownloadProgress
from skaz.secrets import MemorySecretStore
from tests.conftest import TOKEN, FakeHttp
from tests.knowledge.test_agent_install import FakeExecutor

SECRET = "sk-or-fixture-never-shown"


@pytest.fixture
def cloud() -> FakeHttp:
    return FakeHttp()


@pytest.fixture
def secrets() -> MemorySecretStore:
    return MemorySecretStore()


@pytest.fixture
def local_whisper(monkeypatch: pytest.MonkeyPatch) -> dict[str, bool]:
    state = {"installed": True, "cached": False}
    monkeypatch.setattr(asr_providers, "local_asr_available", lambda: state["installed"])
    monkeypatch.setattr(asr_providers, "local_model_cache_present", lambda *a, **k: state["cached"])
    return state


@pytest.fixture
def app(
    kb_config: AppConfig,
    cloud: FakeHttp,
    secrets: MemorySecretStore,
    tmp_path: Path,
    local_whisper: dict[str, bool],
) -> Iterator[Any]:
    application = create_app(kb_config, secret_store=secrets, http_client=cloud.client())
    runtime = application.state.runtime
    # Agents are fakes: no real codex/claude/hermes process is ever started here.
    runtime.kb_agents = build_agents_hub(
        tmp_path / "agents-data",
        settings=runtime.kb.settings,
        codex=None,  # type: ignore[arg-type]
        engines={
            "codex": FakeEngine(
                "codex", status=EngineStatus("codex", installed=False, reason="Codex is not installed.")
            ),
            "claude_code": FakeEngine("claude_code"),
            "hermes": FakeEngine("hermes"),
        },
        executor=FakeExecutor([([], 0)]),
    )
    yield application
    runtime.close()


@pytest.fixture
async def api(app: Any) -> AsyncIterator[httpx.AsyncClient]:
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://127.0.0.1:8765",
        headers={"Authorization": f"Bearer {TOKEN}"},
    ) as client:
        yield client


async def health(api: httpx.AsyncClient) -> dict[str, dict[str, Any]]:
    response = await api.get("/kb/settings/health")
    assert response.status_code == 200, response.text
    return {section["id"]: section for section in response.json()["sections"]}


async def test_slow_agent_check_does_not_hide_library_status(
    app: Any, api: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = app.state.runtime
    registry = runtime.kb_agents.registry
    status = registry._check
    release = asyncio.Event()
    finished = asyncio.Event()
    calls = 0

    async def delayed(engine: str) -> Any:
        nonlocal calls
        calls += 1
        try:
            await release.wait()
            return await status(engine)
        finally:
            finished.set()

    monkeypatch.setattr(registry, "_check", delayed)
    try:
        results = await asyncio.wait_for(asyncio.gather(health(api), health(api)), timeout=0.9)
        for result in results:
            assert "storage" in result
            assert any(p["id"] == "agent-codex" and p["severity"] == "progress"
                       for p in result["accounts"]["problems"])
    finally:
        release.set()
    await asyncio.wait_for(finished.wait(), timeout=1)
    result = await health(api)
    assert calls == 1
    assert any(p["id"] == "agent-codex" and p["severity"] != "progress"
               for p in result["accounts"]["problems"])


def problem(sections: dict[str, dict[str, Any]], section: str, problem_id: str) -> dict[str, Any] | None:
    return next((item for item in sections[section]["problems"] if item["id"] == problem_id), None)


async def test_keys_are_stored_in_the_secret_store_checked_and_never_returned(
    api: httpx.AsyncClient,
    cloud: FakeHttp,
    secrets: MemorySecretStore,
) -> None:
    listed = (await api.get("/kb/settings/keys")).json()
    assert listed == {
        "providers": [
            {"id": provider, "configured": False, "checked_at": None, "valid": None}
            for provider in ("openrouter", "soniox", "openai")
        ]
    }
    cloud.json_route("GET", "openrouter.ai/api/v1/key", {"data": {}})
    saved = await api.put("/kb/settings/keys/openrouter", json={"key": f"  {SECRET}  "})
    assert saved.status_code == 200, saved.text
    assert saved.json()["valid"] is True and saved.json()["checked_at"] and saved.json()["configured"]
    assert secrets.get("openrouter") == SECRET
    assert SECRET not in (await api.get("/kb/settings/keys")).text
    assert (await api.get("/settings")).json()["provider_has_api_key"]["openrouter"] is True

    cloud.json_route("GET", "openrouter.ai/api/v1/key", {"data": {"label": "x"}}, status=401)
    refused = (await api.post("/kb/settings/keys/openrouter/check")).json()
    assert refused["valid"] is False and refused["checked_at"]
    request = cloud.requests[-1]
    assert request.headers["Authorization"] == f"Bearer {SECRET}" and request.content == b""
    sections = await health(api)
    found = problem(sections, "accounts", "key-openrouter")
    assert found is not None and found["severity"] == "error" and sections["accounts"]["state"] == "error"
    assert [action["id"] for action in found["actions"]] == ["check"]

    cloud.json_route("GET", "openrouter.ai/api/v1/key", {"data": {}})
    fixed = await api.post("/kb/settings/health/key-openrouter/check")
    assert (
        fixed.status_code == 200
        and problem({s["id"]: s for s in fixed.json()["sections"]}, "accounts", "key-openrouter") is None
    )

    # A replacement must pass first. Subsequent downtime is not a rejection.
    await api.put("/kb/settings/keys/openrouter", json={"key": "sk-or-another-fixture"})
    assert (await api.get("/kb/settings/keys")).json()["providers"][0]["valid"] is True
    cloud.json_route("GET", "openrouter.ai/api/v1/key", {}, status=503)
    down = await api.post("/kb/settings/keys/openrouter/check")
    assert (
        down.status_code == 502
        and (await api.get("/kb/settings/keys")).json()["providers"][0]["valid"] is None
    )

    deleted = await api.put("/kb/settings/keys/openrouter", json={"key": ""})
    assert deleted.json()["configured"] is False and secrets.get("openrouter") is None
    missing = await api.post("/kb/settings/keys/openrouter/check")
    assert missing.status_code == 409
    assert (await api.put("/kb/settings/keys/anthropic", json={"key": "x"})).status_code == 422


async def test_quick_form_tracks_the_chosen_direct_id_and_rejects_bad_replacements(
    api: httpx.AsyncClient, cloud: FakeHttp, secrets: MemorySecretStore,
) -> None:
    endpoint = "openrouter.ai/api/v1/key"
    cloud.json_route("GET", endpoint, {"data": {}})
    base = "/kb/settings/keys/openrouter"
    assert (await api.put(base, json={"key": SECRET})).status_code == 200
    created = await api.post("/kb/accounts", json={
        "kind": "key", "provider": "openrouter", "agents": [], "key": "second-test-key",
    })
    first, second = created.json()["accounts"]
    other = "/kb/accounts/" + second["id"]
    assert (await api.put(other + "/direct")).status_code == 200
    assert secrets.get("openrouter") == "second-test-key"
    cloud.json_route("GET", endpoint, {}, status=401)
    rejected = await api.put(base, json={"key": "bad-test-key"})
    assert rejected.status_code == 422
    assert secrets.get("openrouter") == "second-test-key"
    assert secrets.get("account:" + first["id"]) == SECRET
    assert (await api.get("/kb/settings/keys")).json()["providers"][0]["valid"] is True
    assert (await api.post(base + "/check")).json()["valid"] is False
    assert secrets.get("openrouter") is None
    assert (await api.delete(other)).status_code == 200
    assert (await api.get("/kb/settings/keys")).json()["providers"][0] == {
        "id": "openrouter", "configured": False, "checked_at": None, "valid": None,
    }
    assert secrets.get("openrouter") is None


async def test_unavailable_key_cannot_be_reported_as_a_refusal(
    api: httpx.AsyncClient, cloud: FakeHttp, secrets: MemorySecretStore,
) -> None:
    cloud.json_route("GET", "openrouter.ai/api/v1/key", {"data": {}})
    path = "/kb/settings/keys/openrouter"
    assert (await api.put(path, json={"key": SECRET})).status_code == 200
    [account] = (await api.get("/kb/accounts")).json()["accounts"]
    name = "account:" + account["id"]
    secrets.delete(name)
    assert (await api.post(path + "/check")).status_code == 502
    status = (await api.get("/kb/settings/keys")).json()["providers"][0]
    assert status["configured"] is False and status["valid"] is None
    assert (await api.get("/kb/accounts")).json()["accounts"] == [account]
    assert problem(await health(api), "accounts", "key-openrouter-unreadable")
    secrets.set(name, SECRET)
    assert (await api.get("/kb/settings/keys")).json()["providers"][0]["valid"] is True


async def test_openalex_check_is_bound_to_the_saved_key_and_cleared_on_delete(
    app: Any, api: httpx.AsyncClient, cloud: FakeHttp, secrets: MemorySecretStore,
) -> None:
    runtime = app.state.runtime
    runtime.kb.connect(None)
    path = "/kb/settings/science"
    assert (await api.put(path, json={"enabled": True, "consent": "topics_dois_ids"})).status_code == 200
    known = "api.openalex.org/works/" + KNOWN_WORK
    cloud.json_route("GET", known, {}, status=503)
    key_path = path + "/openalex-key"
    pending = await api.put(key_path, json={"key": SECRET})
    assert pending.status_code == 200 and pending.json()["openalex_key_works"] is None
    [row] = (await api.get("/kb/accounts")).json()["accounts"]
    assert row["state"] == "unchecked" and row["checked_at"] is None
    cloud.json_route("GET", known, {"id": KNOWN_WORK})
    assert (await api.put(key_path, json={"key": SECRET})).json()["openalex_key_works"] is True
    for code, expected in ((503, 502), (401, 422), (403, 422)):
        cloud.json_route("GET", known, {}, status=code)
        assert (await api.put(key_path, json={"key": "bad-candidate"})).status_code == expected
        assert secrets.get("openalex") == SECRET
        assert (await api.get(path)).json()["openalex_key_works"] is True
    cloud.json_route("GET", "api.openalex.org/works?", {}, status=401)
    for sent in (True, False):
        response = await api.post("/kb/science/search", json={"payload": {"topics": ["models"]}})
        assert response.status_code == 502
        assert ("authorization" in cloud.requests[-1].headers) is sent
    view = (await api.get("/kb/accounts")).json()
    assert view["accounts"][0]["state"] == "refused" and "openalex" not in view["direct"]
    assert (await api.get(path)).json()["openalex_key_works"] is False
    assert (await api.delete("/kb/accounts/" + row["id"])).status_code == 200
    cleared = (await api.get(path)).json()
    assert not cleared["openalex_key_configured"] and cleared["openalex_key_works"] is None


async def test_openalex_late_refusal_does_not_invalidate_a_new_key(
    app: Any, api: httpx.AsyncClient, secrets: MemorySecretStore, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = app.state.runtime
    runtime.kb.connect(None)
    path = "/kb/settings/science"
    await api.put(path, json={"enabled": True, "consent": "topics_dois_ids"})
    key_path = path + "/openalex-key"

    async def answer(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/works/" + KNOWN_WORK:
            return httpx.Response(200, json={"id": KNOWN_WORK})
        assert request.headers["authorization"] == f"Bearer {SECRET}"
        assert (await api.put(key_path, json={"key": "new-verified-key"})).status_code == 200
        return httpx.Response(401)

    async with httpx.AsyncClient(transport=httpx.MockTransport(answer)) as network:
        monkeypatch.setattr(runtime.kb_science.transport, "http", network)
        assert (await api.put(key_path, json={"key": SECRET})).status_code == 200
        failed = await api.post("/kb/science/search", json={"payload": {"topics": ["models"]}})
        assert failed.status_code == 502
        assert (await api.get(path)).json()["openalex_key_works"] is True
        assert secrets.get("openalex") == "new-verified-key"


async def test_direct_speech_switch_and_deletion_stop_only_the_affected_stream(
    app: Any, api: httpx.AsyncClient, cloud: FakeHttp, secrets: MemorySecretStore,
) -> None:
    runtime = app.state.runtime
    cloud.json_route("GET", "api.soniox.com/v1/files", {})
    for key in ("worker-one", "worker-two"):
        created = await api.post("/kb/accounts", json={"kind": "key", "provider": "soniox", "key": key})
        assert created.status_code == 200
    first, second = (await api.get("/kb/accounts")).json()["accounts"]
    assert secrets.get("soniox") == "worker-one"
    speech, other = AsyncMock(), AsyncMock()
    runtime.native_streams.update({
        "one": SimpleNamespace(api_key_provider="soniox", disable_provider=speech),
        "two": SimpleNamespace(api_key_provider="openai", disable_provider=other),
    })
    try:
        assert (await api.put("/kb/accounts/" + second["id"] + "/direct")).status_code == 200
        speech.assert_awaited_once()
        assert secrets.get("soniox") == "worker-two"
        speech.reset_mock()
        assert (await api.delete("/kb/accounts/" + first["id"])).status_code == 200
        speech.assert_not_awaited()
        assert (await api.delete("/kb/accounts/" + second["id"])).status_code == 200
        speech.assert_awaited_once()
        assert secrets.get("soniox") is None
        other.assert_not_awaited()
    finally:
        runtime.native_streams.clear()


async def test_speech_settings_read_and_write_the_existing_settings(
    api: httpx.AsyncClient,
    local_whisper: dict[str, bool],
) -> None:
    speech = (await api.get("/kb/settings/speech")).json()
    assert speech == {
        "provider": "soniox",
        "languages": [],
        "translate_by_default": False,
        "translation_language": "ru",
        "local_model": {
            "model": "small", "state": "missing", "progress": None, "reason": None, "size_bytes": 484_000_000,
        },
        "cloud_consent": False,
    }
    changed = await api.put(
        "/kb/settings/speech",
        json={
            "provider": "local_whisper",
            "languages": ["en", "ru"],
            "translate_by_default": True,
            "translation_language": "en",
        },
    )
    assert changed.status_code == 200, changed.text
    assert changed.json()["provider"] == "local_whisper"
    legacy = (await api.get("/settings")).json()
    assert (
        legacy["transcription_provider"],
        legacy["used_languages"],
        legacy["native_recording_mode"],
        legacy["translation_target_language"],
    ) == ("local-whisper", ["en", "ru"], "translation", "en")
    local_whisper["cached"] = True
    assert (await api.get("/kb/settings/speech")).json()["local_model"]["state"] == "ready"
    local_whisper["installed"] = False
    failed = (await api.get("/kb/settings/speech")).json()["local_model"]
    assert failed["state"] == "failed" and "faster-whisper" in failed["reason"]
    assert (await api.put("/kb/settings/speech", json={"languages": ["xx"]})).status_code in (400, 422)
    assert (await api.put("/kb/settings/speech", json={"provider": "openai"})).status_code == 422


async def test_speech_problems_offer_explicit_fixes_only(
    app: Any,
    api: httpx.AsyncClient,
    secrets: MemorySecretStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sections = await health(api)
    no_key = problem(sections, "speech", "speech-soniox-key")
    assert no_key is not None and no_key["severity"] == "error"
    assert "still_works" in no_key and no_key["stopped"].startswith("New recordings")
    assert [action["id"] for action in no_key["actions"]] == ["use_local"]
    # Nothing switches by itself: the provider is still Soniox until the user clicks.
    assert (await api.get("/settings")).json()["transcription_provider"] == "soniox"

    switched = await api.post("/kb/settings/health/speech-soniox-key/use_local")
    assert switched.status_code == 200, switched.text
    assert (await api.get("/settings")).json()["transcription_provider"] == "local-whisper"
    missing = problem({s["id"]: s for s in switched.json()["sections"]}, "speech", "speech-local-model")
    assert missing is not None and missing["severity"] == "warning"
    assert [action["id"] for action in missing["actions"]] == ["download", "use_soniox"]

    started: list[tuple[str, str]] = []
    preparations = app.state.runtime.local_models

    async def start(model: str, provider: str = "local-whisper") -> tuple[str, None]:
        started.append((provider, model))
        preparations._progress[f"{provider}:{model}"] = DownloadProgress(downloaded_bytes=25, total_bytes=100)
        return "installing", None

    monkeypatch.setattr(preparations, "start", start)
    downloading = await api.post("/kb/settings/health/speech-local-model/download")
    assert started == [("local-whisper", "small")]
    progress = problem({s["id"]: s for s in downloading.json()["sections"]}, "speech", "speech-local-model")
    assert progress is not None and (progress["severity"], progress["progress"]) == ("progress", 0.25)
    assert {s["id"]: s for s in downloading.json()["sections"]}["speech"]["state"] == "progress"

    preparations._progress.clear()
    preparations._reports["local-whisper:small"] = ("error", "No space left for the model.")
    failed = problem(await health(api), "speech", "speech-local-model")
    assert (
        failed is not None
        and failed["severity"] == "error"
        and failed["reason"] == "No space left for the model."
    )
    back = await api.post("/kb/settings/health/speech-local-model/use_soniox")
    assert (
        back.status_code == 200 and (await api.get("/settings")).json()["transcription_provider"] == "soniox"
    )

    assert (await api.post("/kb/settings/health/speech-local-model/download")).status_code == 404
    assert (await api.post("/kb/settings/health/speech-soniox-key/download")).status_code == 409
    assert (await api.post("/kb/settings/health/no-such/thing")).status_code == 404


async def test_sending_audio_to_soniox_is_allowed_and_revoked_only_by_the_user(
    api: httpx.AsyncClient, cloud: FakeHttp,
) -> None:
    """Review B2 #6: the consent lives in the existing settings (``cloud_consent``), never implied."""
    cloud.json_route("GET", "api.soniox.com/v1/files", {"files": []})
    assert (await api.put("/kb/settings/keys/soniox", json={"key": "soniox-test-key"})).status_code == 200
    consent = problem(await health(api), "speech", "speech-soniox-consent")
    assert consent is not None and consent["severity"] == "error"
    assert [(action["id"], action["label"], action["primary"]) for action in consent["actions"]] == [
        ("allow_soniox", "Allow sending audio to Soniox", True),
        ("use_local", "Recognise on this Mac", False),
    ]
    # Choosing Soniox (again) is not consent.
    await api.put("/kb/settings/speech", json={"provider": "local_whisper"})
    chosen = await api.put("/kb/settings/speech", json={"provider": "soniox"})
    assert chosen.json()["cloud_consent"] is False
    assert (await api.get("/settings")).json()["cloud_consent"] is False

    allowed = await api.post("/kb/settings/health/speech-soniox-consent/allow_soniox")
    assert allowed.status_code == 200, allowed.text
    after = {section["id"]: section for section in allowed.json()["sections"]}
    assert problem(after, "speech", "speech-soniox-consent") is None
    assert (await api.get("/settings")).json()["cloud_consent"] is True
    assert (await api.get("/kb/settings/speech")).json()["cloud_consent"] is True
    flows = (await api.get("/kb/settings/privacy")).json()["flows"]
    assert next(flow for flow in flows if flow["where"].startswith("Soniox"))["enabled"]

    revoked = await api.put("/kb/settings/speech", json={"cloud_consent": False})
    assert revoked.status_code == 200 and revoked.json()["cloud_consent"] is False
    assert (await api.get("/settings")).json()["cloud_consent"] is False
    assert problem(await health(api), "speech", "speech-soniox-consent") is not None
    regranted = await api.put("/kb/settings/speech", json={"cloud_consent": True})
    assert regranted.json()["cloud_consent"] is True
    # The action is gone once there is nothing to fix.
    assert (await api.post("/kb/settings/health/speech-soniox-consent/allow_soniox")).status_code == 404


async def test_library_agent_and_decision_problems(app: Any, api: httpx.AsyncClient) -> None:
    sections = await health(api)
    library = problem(sections, "storage", "library-not-connected")
    assert library is not None and sections["storage"]["state"] == "warning"
    connected = await api.post("/kb/settings/health/library-not-connected/connect")
    assert connected.status_code == 200
    assert {s["id"]: s for s in connected.json()["sections"]}["storage"]["state"] == "ok"
    assert (await api.get("/kb/library")).json()["state"] == "ready"

    agent = problem(sections, "accounts", "agent-codex")
    assert agent is not None and agent["title"] == "Codex isn't installed"
    # Not the title again in other words (QA A20).
    assert agent["reason"] == "SKAZ didn't find Codex on this Mac."
    assert [action["id"] for action in agent["actions"]] == ["install"]
    installing = await api.post("/kb/settings/health/agent-codex/install")
    assert installing.status_code == 200
    assert app.state.runtime.kb_agents.installs.recipes["codex"].name == "Codex"

    # Only the main agent is a problem: Claude Code / Hermes not ready doesn't raise anything.
    assert all(
        item["id"] == "agent-codex"
        for item in sections["accounts"]["problems"]
        if item["id"].startswith("agent-")
    )

    assert (await api.put("/kb/decisions/provider", json={"provider": "local"})).status_code == 200
    local = problem(await health(api), "models", "decisions-local")
    assert local is not None and local["severity"] == "warning"
    assert [action["id"] for action in local["actions"]] == ["download", "use_cloud"]
    # Back to the cloud only with the consent the user gave for it: here none was given.
    refused = await api.post("/kb/settings/health/decisions-local/use_cloud")
    assert refused.status_code == 409
    assert (await api.get("/kb/decisions")).json()["provider"] == "local"

    assert (
        await api.put("/kb/decisions/provider", json={"provider": "openrouter_jev", "cloud_consent": True})
    ).status_code == 200
    no_key = problem(await health(api), "models", "decisions-openrouter")
    assert no_key is not None and no_key["actions"][0]["id"] == "use_local"
    assert (await api.post("/kb/settings/health/decisions-openrouter/use_local")).status_code == 200
    assert (await api.get("/kb/decisions")).json()["provider"] == "local"


async def test_privacy_follows_the_current_choices(api: httpx.AsyncClient) -> None:
    flows = (await api.get("/kb/settings/privacy")).json()["flows"]
    enabled = {(flow["where"], flow["what"][:20]) for flow in flows if flow["enabled"]}
    assert ("Soniox (cloud speech recognition)", "Audio of recordings") not in enabled  # no consent yet
    assert any(where.startswith("Codex") for where, _ in enabled)
    assert not any(where.startswith("Claude Code") for where, _ in enabled)
    assert (await api.put("/settings", json={"cloud_consent": True})).status_code == 200
    flows = (await api.get("/kb/settings/privacy")).json()["flows"]
    soniox = next(flow for flow in flows if flow["where"].startswith("Soniox"))
    assert soniox["enabled"] and soniox["when"]
    await api.put("/kb/agents/default", json={"engine": "claude_code"})
    flows = (await api.get("/kb/settings/privacy")).json()["flows"]
    chat = [flow for flow in flows if flow["when"] == "When you ask in a chat" and flow["enabled"]]
    assert [flow["where"].split(" ·")[0] for flow in chat] == ["Claude Code"]


async def test_about_has_version_build_and_licenses(
    api: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("SKAZ_APP_VERSION", "0.3.0")
    monkeypatch.setenv("SKAZ_BUILD", "2026-10-15 abc1234")
    about = (await api.get("/kb/settings/about")).json()
    assert about["version"] == "0.3.0" and about["build"] == "2026-10-15 abc1234"
    names = {item["name"]: item["license"] for item in about["licenses"]}
    assert names["yt-dlp"] == "Unlicense" and names["FFmpeg"].startswith("LGPL")
    assert names["T-Decision-1 2B"] == names["T-Decision-1 4B"] == "Apache-2.0" and all(
        item["url"].startswith("https://") for item in about["licenses"]
    )
    monkeypatch.delenv("SKAZ_BUILD")
    assert (await api.get("/kb/settings/about")).json()["build"] == "development"


async def test_settings_routes_require_the_token(app: Any) -> None:
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:8765"
    ) as anonymous:
        for path in (
            "/kb/settings/health",
            "/kb/settings/keys",
            "/kb/settings/speech",
            "/kb/settings/privacy",
            "/kb/settings/about",
        ):
            assert (await anonymous.get(path)).status_code == 401, path


async def test_an_unreadable_secret_store_is_a_problem_not_silently_keyless(
    api: httpx.AsyncClient, secrets: MemorySecretStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 0.4.0 B1, user decision B1-6 A: science requests go on without the key, but Settings says so.
    assert problem(await health(api), "accounts", "key-openalex-unreadable") is None

    real_get = secrets.get

    def broken(name: str) -> str | None:
        if name == "openalex":
            raise OSError("keychain locked")
        return real_get(name)

    monkeypatch.setattr(secrets, "get", broken)
    found = problem(await health(api), "accounts", "key-openalex-unreadable")
    assert found is not None and found["severity"] == "warning"
    assert "without your key" in found["reason"]

    monkeypatch.undo()
    assert problem(await health(api), "accounts", "key-openalex-unreadable") is None


async def test_an_unreadable_key_never_breaks_the_problem_list(
    api: httpx.AsyncClient, secrets: MemorySecretStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    real_get = secrets.get

    def broken(name: str) -> str | None:
        if name in ("soniox", "openai"):
            raise OSError("keychain item unreadable")
        return real_get(name)

    monkeypatch.setattr(secrets, "get", broken)
    sections = await health(api)  # was a 500 before 0.4.0
    for provider in ("soniox", "openai"):
        found = problem(sections, "accounts", f"key-{provider}-unreadable")
        assert found is not None and found["severity"] == "warning", provider
    assert problem(sections, "accounts", "key-openrouter-unreadable") is None


async def test_a_locked_secret_store_shows_problems_instead_of_a_500(
    api: httpx.AsyncClient, secrets: MemorySecretStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    def locked(_name: str) -> str | None:
        raise OSError("keychain locked")

    monkeypatch.setattr(secrets, "get", locked)
    sections = await health(api)
    ids = {item["id"] for section in sections.values() for item in section["problems"]}
    assert {"key-openrouter-unreadable", "key-openalex-unreadable"} <= ids
    assert any(i.startswith("health-") and i.endswith("-unreadable") for i in ids)
