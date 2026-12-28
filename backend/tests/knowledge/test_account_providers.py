"""Account checks never send the value to an arbitrary host, a redirect or a log."""

import secrets

import httpx
import pytest

from skaz.knowledge.account_providers import PROVIDERS, Delivery, check_provider, first_local_model


def test_account_capabilities_and_display() -> None:
    assert PROVIDERS["chatgpt"].agents == ("codex", "hermes", "opencode")
    assert {p.id for p in PROVIDERS.values() if "codex" in p.agents} == {"chatgpt", "openai"}
    assert PROVIDERS["openrouter"].agents == ("hermes", "opencode")
    value = secrets.token_hex()
    assert value not in repr(Delivery("a", "openrouter", "key", None, value))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("code", "expected"),
    [
        (200, "ok"),
        (401, "refused"),
        (403, "refused"),
        (307, "unchecked"),
        (429, "unchecked"),
        (503, "unchecked"),
    ],
)
async def test_authentication_required_for_check(
    code: int, expected: str, caplog: pytest.LogCaptureFixture
) -> None:
    value = secrets.token_hex()
    calls: list[str] = []

    def handle(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        assert request.method == "GET"
        assert request.headers["authorization"] == f"Bearer {value}"
        return httpx.Response(
            code, headers={"location": "https://example.invalid"}, json={"data": {"limit": 3}}
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle), follow_redirects=True) as client:
        assert await check_provider(client, "openrouter", value, None) == expected
        with pytest.raises(ValueError):
            await check_provider(client, "openrouter", value, "https://example.invalid")
    assert calls == ["https://openrouter.ai/api/v1/key"]
    assert value not in caplog.text


@pytest.mark.asyncio
async def test_local_is_loopback_only_and_never_gets_a_key() -> None:
    def handle(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == "http://127.0.0.1:11434/v1/models"
        assert "authorization" not in request.headers
        return httpx.Response(200, json={"data": [{"id": "local-model"}]})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
        base = "http://127.0.0.1:11434/v1"
        assert await first_local_model(client, "ollama", base) == "local-model"
        assert await check_provider(client, "ollama", None, base) == "ok"
        for text in ("http://example.invalid", "http://127.0.0.1@other", base + "?q=1", base + "/path"):
            with pytest.raises(ValueError):
                await check_provider(client, "ollama", None, text)
        with pytest.raises(ValueError):
            await check_provider(client, "ollama", secrets.token_hex(), base)


@pytest.mark.asyncio
async def test_malformed_success_or_unreachable_endpoint_is_unchecked() -> None:
    def handle(request: httpx.Request) -> httpx.Response:
        if request.url.host == "api.openai.com":
            raise httpx.ConnectError("offline")
        return httpx.Response(200, text="not a model catalogue")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
        for provider in ("openai", "anthropic", "gemini", "openrouter"):
            assert await check_provider(client, provider, secrets.token_hex(), None) == "unchecked"


@pytest.mark.parametrize("provider_id", sorted(PROVIDERS))
async def test_registered_connection_uses_its_own_probe_and_model_route(provider_id: str) -> None:
    """All 33 contracts, using synthetic responses. No provider is contacted."""
    from skaz.knowledge.account_routes import model_slot, slot_for

    assert len(PROVIDERS) == 33
    entry = PROVIDERS[provider_id]
    key = secrets.token_urlsafe() if entry.kind == "key" else None
    base = "http://127.0.0.1:11434" if entry.kind == "local" else None
    requests = []
    status = 200

    def check(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        assert str(request.url) == (base + "/v1/models" if base else entry.endpoint)
        if base:
            assert not ({"authorization", "x-api-key", "x-goog-api-key"} & set(request.headers))
        elif provider_id == "anthropic":
            assert request.headers["x-api-key"] == key
        elif provider_id == "gemini":
            assert request.headers["x-goog-api-key"] == key
        else:
            assert request.headers["authorization"] == f"Bearer {key}"
        data = {"limit": 1} if provider_id == "openrouter" else [{"id": "model"}]
        return httpx.Response(status, json={"data": data})

    async with httpx.AsyncClient(transport=httpx.MockTransport(check)) as client:
        result = await check_provider(client, provider_id, key, base)
        if provider_id == "openalex" or entry.kind == "signin":
            assert result == "unchecked" and not requests
        else:
            assert result == "ok" and len(requests) == 1
            status = 401
            assert await check_provider(client, provider_id, key, base) == "refused"
            assert len(requests) == 2

    hermes = {"openai": "openai-api", "chatgpt": "openai-codex", "moonshot": "kimi-coding"}
    opencode = {"openai": "openai", "chatgpt": "openai", "copilot": "github-copilot",
                "gemini": "google", "moonshot": "moonshotai", "opencode-zen": "opencode",
                "nebius-token-factory": "nebius", "ai-gateway": "vercel", "novita": "novita-ai",
                "fireworks": "fireworks-ai"}
    if "hermes" in entry.agents:
        model = hermes.get(provider_id, provider_id) + ":model"
        assert model_slot("hermes", model) == slot_for("hermes", provider_id) == provider_id
    if "opencode" in entry.agents:
        model = opencode.get(provider_id, provider_id) + "/model"
        expected = "openai" if provider_id == "chatgpt" else provider_id
        assert model_slot("opencode", model) == slot_for("opencode", provider_id) == expected
    if "codex" in entry.agents:
        assert model_slot("codex", "model") == slot_for("codex", provider_id) == "openai"
