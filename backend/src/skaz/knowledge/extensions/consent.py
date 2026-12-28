"""Immutable action identities and safe values for MCP approval cards."""
from __future__ import annotations

import hashlib
import json
import re
from typing import Any
from urllib.parse import urlsplit, urlunsplit

_SECRET = re.compile(
    r"(?:password|passwd|secret|token|apikey|authorization|cookie|credential|privatekey|accesskey|sessionkey)",
    re.I,
)
_VALUE = re.compile(
    r"(?:bearer\s+(?!…(?:\s|[.,;:)]|$))\S+|\b(?:sk-|ghp_|xox[baprs]-)[a-z0-9_-]{12,}"
    r"|-----BEGIN .*PRIVATE KEY)", re.I,
)
_URL = re.compile(r"https?://[^\s<>\"']+", re.I)
MASKED = "[redacted]"

FAILURES = {
    "remote": "The connected app reported an error. Check the request in the app before trying again.",
    "timeout": "The outcome is unknown. Check the app before trying again with again=true.",
    "inactive": "The connection is inactive or unavailable. Check it in Settings → Tools.",
    "changed": "The connection or tool changed. Refresh its tools and review the new request.",
    "invalid": "The app returned an unreadable result. Check the original in the connected app.",
    "connection": "The app could not be reached. Check the connection in Settings → Tools.",
}


def clean_text(text: str) -> str:
    if _VALUE.search(text):
        return MASKED
    return _URL.sub(lambda match: public_recipient(match[0]), text)


def has_secret(text: str) -> bool:
    return _VALUE.search(text) is not None


def secret_name(name: str) -> bool:
    return _SECRET.search(re.sub(r"[^a-zA-Z]", "", name)) is not None


def shown_source(source: str) -> str:
    """The whole address or command for a decision card: a part left out could be the part that matters."""
    return _VALUE.sub(MASKED, source)


def public_value(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: MASKED if _SECRET.search(re.sub(r"[^a-zA-Z]", "", key)) else public_value(item)
                for key, item in value.items()}
    if isinstance(value, list):
        return [public_value(item) for item in value]
    return clean_text(value) if isinstance(value, str) else value


def public_recipient(recipient: str) -> str:
    if recipient.startswith(("npx ", "uvx ")):
        return clean_text(recipient)
    try:
        url = urlsplit(recipient)
        if url.scheme not in ("https", "http") or not url.hostname:
            return "Connected app"
        host = url.netloc.rsplit("@", 1)[-1]
        path = "/".join(part if len(part) <= 32 and not _VALUE.search(part) else MASKED
                        for part in url.path.split("/"))
        return urlunsplit((url.scheme, host, path, "", ""))
    except ValueError:
        return "Connected app"


def operation_identity(tool: dict[str, Any]) -> dict[str, Any]:
    """The original stored identity. Execution hints never give or invalidate consent."""
    return {key: value for key, value in tool.items() if key != "annotations"}


def repeatable(tool: dict[str, Any]) -> bool:
    hints = tool.get("annotations")
    return isinstance(hints, dict) and any(hints.get(k) is True for k in ("readOnlyHint", "idempotentHint"))


def action_key(connection: dict[str, Any], tool: dict[str, Any]) -> str:
    # Exact address including query, operation schema and revocation generation stay out of UI/logs.
    target = [connection["recipient"], operation_identity(tool), connection.get("revision", ""),
              bool(connection.get("ambiguous"))]
    return hashlib.sha256(json.dumps(target, sort_keys=True).encode()).hexdigest()


def failure_category(message: str) -> str:
    if message in FAILURES.values():
        return next(key for key, value in FAILURES.items() if value == message)
    message = message.lower()
    if "timed out" in message or "timeout" in message:
        return "timeout"
    if "changed" in message:
        return "changed"
    if "inactive" in message or "unavailable" in message:
        return "inactive"
    if "invalid" in message or "file" in message or "result" in message:
        return "invalid"
    return "connection"
