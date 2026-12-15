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
