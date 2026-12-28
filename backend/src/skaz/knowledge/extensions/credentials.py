"""Credentials belong to one connection. Only public metadata goes into the catalogue."""
from __future__ import annotations

import re
from collections.abc import Iterable
from typing import Any
from urllib.parse import parse_qsl, quote, quote_plus, urlsplit

# Match words in parameter names, never fragments of unrelated words.
_PART = re.compile(r"[a-zA-Z0-9]+")
_CAMEL = re.compile(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")
_CREDENTIAL = re.compile(
    r"(?:x?api|access|private|public|session|secret|subscription|auth|client|service|signing)?key"
    r"|(?:api|access|refresh|auth|bearer|session|id|security)?token"
    r"|(?:api|client|consumer|app)?secret|auth|authorization|bearer|pass(?:word|wd|phrase)?|pwd"
    r"|signature|sig|credentials?|jwt",
    re.I,
)


def looks_like_key(value: str) -> bool:
    """A long opaque value or a mix of letters and digits/symbols."""
    if len(value) < 8 or any(c.isspace() for c in value):
        return False
    if value.isdecimal():
        return len(value) >= 16
    # A title-cased word or a hyphenated setting name alone is not opaque.
    mixed = any(c.isupper() for c in value[1:]) and any(c.islower() for c in value[1:])
    return (mixed or any(c.isdigit() or c in "+/=" for c in value)
            or len(value) >= 20)


def _credential(name: str, value: str) -> bool:
    parts = _PART.findall(name)
    if not parts:
        return False
    if _CREDENTIAL.fullmatch(parts[-1]) or _CREDENTIAL.fullmatch(_CAMEL.split(parts[-1])[-1]):
        return True
    return looks_like_key(value) and any(
        _CREDENTIAL.fullmatch(part) or any(map(_CREDENTIAL.fullmatch, _CAMEL.split(part)))
        for part in parts
    )


def query_credentials(url: str) -> list[str]:
    """Return decoded credentials, also for connections saved before URL checks."""
    try:
        query = urlsplit(url).query
    except ValueError:
        return []
    return [value for name, value in parse_qsl(query) if _credential(name, value)]


def _forms(value: str) -> set[str]:
    encoded = {quote(value), quote(value, safe=""), quote_plus(value),
               "".join(f"%{byte:02X}" for byte in value.encode())}
    return {value, *encoded, *(re.sub(r"%[0-9A-F]{2}", lambda m: m[0].lower(), s) for s in encoded)}


class Redactor:
    """Mask only this server's secrets. Keep the real settings and protocol state on the wire."""

    def __init__(self, fields: Iterable[str] = (), *, url: str = "") -> None:
        secrets = {value for value in (*fields, *query_credentials(url)) if len(value) >= 8}
        secrets.update({value[7:] for value in secrets
                        if value.lower().startswith("bearer ") and len(value[7:]) >= 8})
        self._forms = sorted({form for value in secrets for form in _forms(value)}, key=len, reverse=True)

    def text(self, text: str) -> str:
        for form in self._forms:
            text = text.replace(form, "…")
        return text

    def text_file(self, data: bytes) -> bytes:
        for form in self._forms:
            data = data.replace(form.encode(), "…".encode())
        return data

    def clean(self, value: Any) -> Any:
        if not self._forms:
            return value
        if isinstance(value, str):
            return self.text(value)
        if isinstance(value, dict):
            return {self.text(k): self.clean(v) for k, v in value.items()}
        if isinstance(value, list):
            return [self.clean(v) for v in value]
        if isinstance(value, int) and str(value) in self._forms:
            return "…"
        return value
