"""Display and verify the selected SKAZ accounts. Unmanaged environment keys use legacy checks."""
from __future__ import annotations

import hashlib
import secrets
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal, get_args

import httpx

from ...native_io import disk_call
from ..account_models import KbAccount
from ..account_service import AccountError, AccountService
from ..errors import KnowledgeError
from ..store.repositories import SettingsRepository

KeyProvider = Literal["openrouter", "soniox", "openai"]
KEY_PROVIDERS: tuple[KeyProvider, ...] = get_args(KeyProvider)
LABELS: dict[KeyProvider, str] = {"openrouter": "OpenRouter", "soniox": "Soniox", "openai": "OpenAI"}
#: One authenticated request per provider that reads nothing of the user's and costs nothing.
CHECK_URLS: dict[KeyProvider, str] = {
    "openrouter": "https://openrouter.ai/api/v1/key",
    "soniox": "https://api.soniox.com/v1/files?limit=1",
    "openai": "https://api.openai.com/v1/models",
}
CHECK_TIMEOUT_S = 15.0
_STORE_KEY = "settings.keys.check."
_SALT_KEY = "settings.keys.fingerprint_salt"
#: PBKDF2 rounds for a fingerprint: computed once per key and process (memoised).
FINGERPRINT_ROUNDS = 100_000


class KeyCheckFailed(KnowledgeError):
    """The provider couldn't be asked (network, outage): nothing is known about the key."""

    status_code = 502


class NoKey(KnowledgeError):
    status_code = 409


@dataclass(frozen=True)
class KeyStatus:
    id: KeyProvider
    configured: bool
    checked_at: str | None
    valid: bool | None


def fingerprint(key: str, salt: bytes) -> str:
    """Identifies *which* key was checked: PBKDF2-HMAC-SHA256 with this installation's secret salt.

    Not reversible, salted per installation (the same key gives different fingerprints
    on two Macs) and slow to brute-force; too short to stand in for the key.
    """
    return hashlib.pbkdf2_hmac("sha256", key.encode("utf-8"), salt, FINGERPRINT_ROUNDS).hex()[:32]


class KeyChecks:
    def __init__(self, settings: SettingsRepository, api_key: Callable[[str], str | None],
                 http: httpx.AsyncClient, accounts: AccountService | None = None) -> None:
        self._accounts = accounts
        self._settings = settings
        self._api_key = api_key
        self._http = http
        self._fingerprints: dict[str, str] = {}

    def _salt(self) -> bytes:
        stored = self._settings.get(_SALT_KEY)
        if isinstance(stored, str) and len(stored) == 64:
            return bytes.fromhex(stored)
        salt = secrets.token_bytes(32)
        self._settings.set(_SALT_KEY, salt.hex())
        return salt

    def _fingerprint(self, key: str) -> str:
        if key not in self._fingerprints:
            self._fingerprints[key] = fingerprint(key, self._salt())
        return self._fingerprints[key]

    def _selected(self, provider: KeyProvider) -> KbAccount | None:
        if self._accounts is None:
            return None
        book = self._accounts.store.read()
        return book.accounts.get(book.direct.get(provider) or "")

    def status(self, provider: KeyProvider) -> KeyStatus:
        row = self._selected(provider)
        if row is not None:
            if self._accounts is None or not self._accounts.store.vault.get("account:" + row.id):
                # Health reports a locked/missing vault separately from a provider refusal.
                raise OSError("The selected account key could not be read.")
            if row.state == "refused":
                return KeyStatus(provider, True, row.checked_at, False)
            return KeyStatus(provider, True, row.checked_at, True if row.state == "ok" else None)
        key = self._api_key(provider)
        if not key:
            return KeyStatus(provider, False, None, None)
        record: Any = self._settings.get(_STORE_KEY + provider)
        if isinstance(record, dict) and record.get("fingerprint") == self._fingerprint(key):
            return KeyStatus(provider, True, record.get("checked_at"), bool(record.get("valid")))
        return KeyStatus(provider, True, None, None)

    def statuses(self) -> list[KeyStatus]:
        results = []
        for provider in KEY_PROVIDERS:
            try:
                results.append(self.status(provider))
            except OSError:
                results.append(KeyStatus(provider, False, None, None))
        return results

    def forget(self, provider: KeyProvider) -> None:
        self._settings.set(_STORE_KEY + provider, None)

    async def check(self, provider: KeyProvider) -> KeyStatus:
        row = await disk_call(self._selected, provider)
        if row is not None and self._accounts is not None:
            try:
                result = await self._accounts.apply("check", row.id)
            except (AccountError, OSError):
                raise KeyCheckFailed(f"Could not check {LABELS[provider]}. Try again.") from None
            checked = next(r for r in result.accounts if r.id == row.id)
            if checked.state == "unchecked" or checked.checked_at == row.checked_at:
                raise KeyCheckFailed(f"{LABELS[provider]} didn't answer the check now. Try again later.")
            return await disk_call(self.status, provider)
        key = self._api_key(provider)
        if not key:
            raise NoKey(f"No {LABELS[provider]} key is stored.")
        try:
            response = await self._http.get(CHECK_URLS[provider], headers={"Authorization": f"Bearer {key}"},
                                            timeout=CHECK_TIMEOUT_S)
        except httpx.HTTPError as error:
            raise KeyCheckFailed(f"SKAZ couldn't reach {LABELS[provider]}. Check the internet connection."
                                 ) from error
        if response.status_code in (401, 403):
            valid = False
        elif response.is_success:
            valid = True
        else:
            raise KeyCheckFailed(f"{LABELS[provider]} didn't answer the check now. Try again later.")
        checked_at = datetime.now(UTC).isoformat(timespec="seconds")
        self._settings.set(_STORE_KEY + provider,
                           {"fingerprint": self._fingerprint(key), "checked_at": checked_at, "valid": valid})
        return KeyStatus(provider, True, checked_at, valid)
