"""Capabilities, fixed provider endpoints and low-cost credential checks for Paper."""

from __future__ import annotations

from dataclasses import dataclass, field
from urllib.parse import urlsplit

import httpx

from ..catalog import ANTHROPIC_MODELS_URL, ANTHROPIC_VERSION, OPENAI_MODELS_URL


@dataclass(frozen=True)
class Delivery:
    id: str
    provider: str
    kind: str
    base_url: str | None
    key: str | None = field(default=None, repr=False)


class DeliveryError(Exception):
    """Only a user-safe description may leave the CLI boundary."""


@dataclass(frozen=True)
class Provider:
    id: str
    label: str
    kind: str
    agents: tuple[str, ...]
    endpoint: str = ""


_BOTH = ("hermes", "opencode")
_ALL = ("codex", *_BOTH)


def _key(name: str, label: str, base: str) -> Provider:
    return Provider(name, label, "key", _BOTH, f"https://{base}/models")


# The account chooser and the agent assignment checks use this same table. Never accept a
# remote endpoint from the renderer: even an HTTP redirect must not receive a credential.
_PROVIDERS = (
    Provider("openai", "OpenAI", "key", _ALL, OPENAI_MODELS_URL),
    Provider("anthropic", "Anthropic", "key", _BOTH, ANTHROPIC_MODELS_URL),
    # OpenRouter's public model list also answers anonymous requests.
    Provider("openrouter", "OpenRouter", "key", _BOTH, "https://openrouter.ai/api/v1/key"),
    _key("gemini", "Google AI", "generativelanguage.googleapis.com/v1beta"),
    _key("deepseek", "DeepSeek", "api.deepseek.com"),
    _key("moonshot", "Moonshot AI", "api.moonshot.ai/v1"),
    Provider("ollama", "Ollama", "local", _BOTH),
    Provider("lmstudio", "LM Studio", "local", _BOTH),
    Provider("chatgpt", "ChatGPT", "signin", _ALL),
    Provider("copilot", "GitHub Copilot", "signin", ("opencode",)),
    Provider("nous", "Nous", "signin", ("hermes",)),
    _key("opencode-zen", "OpenCode Zen", "opencode.ai/zen/v1"),
    _key("zai", "Z.ai", "api.z.ai/api/paas/v4"),
    _key("huggingface", "Hugging Face", "router.huggingface.co/v1"),
    _key("nvidia", "NVIDIA NIM", "integrate.api.nvidia.com/v1"),
    _key("fireworks", "Fireworks", "api.fireworks.ai/inference/v1"),
    _key("xai", "xAI", "api.x.ai/v1"),
    _key("deepinfra", "DeepInfra", "api.deepinfra.com/v1/openai"),
    _key("novita", "Novita", "api.novita.ai/openai/v1"),
    _key("nebius-token-factory", "Nebius", "api.tokenfactory.nebius.com/v1"),
    _key("ai-gateway", "Vercel AI Gateway", "ai-gateway.vercel.sh/v1"),
    _key("minimax", "MiniMax", "api.minimax.io/v1"),
    _key("alibaba", "Alibaba Cloud", "dashscope-intl.aliyuncs.com/compatible-mode/v1"),
    _key("stepfun", "StepFun", "api.stepfun.ai/step_plan/v1"),
    _key("xiaomi", "Xiaomi MiMo", "api.xiaomimimo.com/v1"),
    _key("upstage", "Upstage", "api.upstage.ai/v1"),
    _key("arcee", "Arcee", "api.arcee.ai/api/v1"),
    _key("kilocode", "Kilo Code", "api.kilo.ai/api/gateway"),
    _key("tencent-tokenhub", "Tencent Hunyuan", "tokenhub.tencentmaas.com/v1"),
    _key("opencode-go", "OpenCode Go", "opencode.ai/zen/go/v1"),
    _key("gmi", "GMI Cloud", "api.gmi-serving.com/v1"),
    # SKAZ's own non-chat keys survive migration without gaining any agent permissions.
    Provider("soniox", "Soniox", "key", (), "https://api.soniox.com/v1/files?limit=1"),
    Provider("openalex", "OpenAlex", "key", ()),
)
PROVIDERS = {p.id: p for p in _PROVIDERS}


def _local_models(base: str | None) -> str:
    u = urlsplit(base or "")
    if (
        u.scheme not in {"http", "https"}
        or u.hostname not in {"localhost", "127.0.0.1", "::1"}
        or u.username is not None
        or u.password is not None
        or u.query
        or u.fragment
        or u.path.rstrip("/") not in {"", "/v1"}
        or not u.port
        or not base
        or any(ord(c) <= 32 or c in "?#\\" for c in base)
    ):
        raise ValueError("Enter the address and port of a local server.")
    return f"{u.scheme}://{u.netloc}/v1/models"


async def _probe(
    http: httpx.AsyncClient, provider: str, key: str | None, base_url: str | None
) -> tuple[str, list[str]]:
    p = PROVIDERS.get(provider)
    if p is None or (base_url is not None and p.kind != "local") or (p.kind != "key" and key is not None):
        raise ValueError("Invalid provider settings.")
    headers: dict[str, str] = {}
    endpoint = p.endpoint
    if p.kind == "local":
        endpoint = _local_models(base_url)
    elif p.kind == "signin" or not endpoint:
        return "unchecked", []
    elif not key or not key.isascii() or not key.isprintable() or any(c.isspace() for c in key):
        return "refused", []
    elif provider == "anthropic":
        headers = {"x-api-key": key, "anthropic-version": ANTHROPIC_VERSION}
    elif provider == "gemini":
        headers = {"x-goog-api-key": key}
    else:
        headers = {"Authorization": f"Bearer {key}"}

    try:
        response = await http.get(endpoint, headers=headers, follow_redirects=False, timeout=10.0)
        if response.status_code in (401, 403):
            return "refused", []
        if provider == "soniox" and response.is_success:
            return "ok", []
        if response.status_code != 200:
            return "unchecked", []
        body = response.json()
    except (httpx.HTTPError, ValueError):
        return "unchecked", []
    if not isinstance(body, dict):
        return "unchecked", []
    if provider == "openrouter":
        return ("ok" if isinstance(body.get("data"), dict) else "unchecked"), []
    models = body.get("data", body.get("models"))
    if not isinstance(models, list):
        return "unchecked", []
    names = [item["id"] for item in models[:1000] if isinstance(item, dict)
             and isinstance(item.get("id"), str) and 0 < len(item["id"]) <= 256 and item["id"].isprintable()]
    return "ok", names


async def check_provider(
    http: httpx.AsyncClient, provider: str, key: str | None, base_url: str | None
) -> str:
    return (await _probe(http, provider, key, base_url))[0]


async def first_local_model(http: httpx.AsyncClient, provider: str, base_url: str) -> str | None:
    models = await local_models(http, provider, base_url)
    return models[0] if models else None


async def local_models(http: httpx.AsyncClient, provider: str, base_url: str) -> list[str]:
    return (await _probe(http, provider, None, base_url))[1]
