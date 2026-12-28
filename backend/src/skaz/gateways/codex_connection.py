"""Official Codex account lifecycle in SKAZ's own profile, never another app's tokens."""
from __future__ import annotations

import asyncio
import re
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlparse

from ..knowledge.agents.runtime_mode import bb_desktop_mode
from .codex_locate import CodexLocation, locate_codex
from .codex_rpc import CodexRpc
from .codex_session import DISABLED_FEATURES

# How long the official browser login may stay open before it is abandoned.
LOGIN_TIMEOUT_S: float = 300

# `login` in the view: idle, pending (browser page open), or how the last
# attempt ended without an account — failed, cancelled or timed_out. The UI
# watches it instead of asking the user to re-check after signing in.
LOGIN_FAILURES = {
    "failed": "Login did not complete",
    "cancelled": "Login cancelled",
    "timed_out": "Login timed out",
}


# Oldest Codex release whose app-server protocol SKAZ was verified against.
# Newer releases are accepted; what SKAZ actually reads is shape-checked instead,
# so a breaking change surfaces as an explicit "incompatible", never a fallback.
MIN_CODEX_VERSION: tuple[int, int, int] = (0, 149, 1)
_VERSION = re.compile(r"^codex-cli (\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$")


def parse_codex_version(text: str) -> tuple[int, int, int] | None:
    match = _VERSION.match(text.strip())
    if match is None:
        return None
    return int(match[1]), int(match[2]), int(match[3])


def _dotted(version: tuple[int, int, int]) -> str:
    return ".".join(str(part) for part in version)


class UnexpectedCodexReply(Exception):
    """A Codex reply lacks a field SKAZ reads: the installed version is not usable."""

    def __init__(self, method: str) -> None:
        self.method = method
        super().__init__(method)


def _account_type(reply: object) -> str | None:
    """The signed-in account type, or None when signed out; raises on another shape."""
    if not isinstance(reply, dict) or "account" not in reply:
        raise UnexpectedCodexReply("account/read")
    account = reply["account"]
    if account is None:
        return None
    if not isinstance(account, dict) or not isinstance(account.get("type"), str):
        raise UnexpectedCodexReply("account/read")
    return str(account["type"])


def _model_page(reply: object) -> tuple[list[dict[str, Any]], str | None]:
    """Visible models of one model/list page and the next cursor; raises on another shape."""
    if not isinstance(reply, dict) or not isinstance(reply.get("data"), list):
        raise UnexpectedCodexReply("model/list")
    cursor = reply.get("nextCursor")
    if cursor is not None and not isinstance(cursor, str):
        raise UnexpectedCodexReply("model/list")
    models: list[dict[str, Any]] = []
    for model in reply["data"]:
        if not isinstance(model, dict):
            raise UnexpectedCodexReply("model/list")
        efforts = model.get("supportedReasoningEfforts")
        if (not isinstance(model.get("model"), str) or not isinstance(model.get("displayName"), str)
                or not isinstance(efforts, list)
                or not all(isinstance(e, dict) and isinstance(e.get("reasoningEffort"), str)
                           for e in efforts)):
            raise UnexpectedCodexReply("model/list")
        if not model.get("hidden"):
            models.append({"id": model["model"], "label": model["displayName"],
                           "efforts": [e["reasoningEffort"] for e in efforts]})
    return models, cursor


class CodexConnection:
    def __init__(self, root: Path) -> None:
        self.root = root
        self.cwd = root / "work"
        self.binary: str | None = None
        self.location: CodexLocation | None = None
        self.view: dict[str, Any] = {
            "status": "unchecked", "version": None, "models": [], "error": None,
            "web_available": False, "install_available": False, "login": "idle",
            "path": None, "relogin_available": self.consented(),
        }
        self._login: CodexRpc | None = None
        self._login_waiter: asyncio.Task[None] | None = None
        self._lock = asyncio.Lock()

    def locate(self) -> CodexLocation | None:
        """Re-read the active profile's permission even if the last check succeeded."""
        return locate_codex(data_dir=self.root.parent.parent) if bb_desktop_mode() else locate_codex()

    # A successful sign-in records consent, so an expired sign-in can be renewed
    # in one click. An explicit sign-out removes it and consent is asked again.
    def _consent_marker(self) -> Path:
        return self.root / "consent"

    def consented(self) -> bool:
        return self._consent_marker().is_file()

    def _record_consent(self, value: bool) -> None:
        marker = self._consent_marker()
        if value:
            self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
            marker.write_text("chatgpt\n", encoding="utf-8")
        else:
            marker.unlink(missing_ok=True)
        self.view["relogin_available"] = value

    def _using_key(self) -> bool:
        auth = self.root / "key-profile" / "auth.json"
        if auth.parent.is_symlink() or auth.is_symlink():
            raise OSError("Redirected Codex account settings.")
        return auth.is_file()

    def environment(self, *, browser: bool = False) -> dict[str, str]:
        for name in ("home", "profile", "work", "tmp"):
            (self.root / name).mkdir(mode=0o700, parents=True, exist_ok=True)
        path = self.location.child_path() if self.location else "/usr/bin:/bin"
        profile = "key-profile" if not browser and self._using_key() else "profile"
        return {
            "HOME": str(self.root / "home"), "CODEX_HOME": str(self.root / profile),
            "TMPDIR": str(self.root / "tmp"), "LANG": "en_US.UTF-8", "PATH": path,
        }

    def rpc(self, *, max_message_bytes: int = 1024 * 1024,
            web_search: Literal["disabled", "live"] = "disabled", browser: bool = False) -> CodexRpc:
        """``web_search="live"`` only for W-3b's clean search run (``knowledge/agents/web_runner.py``):
        a process of its own whose one thread holds nothing but the approved query."""
        if self.binary is None:
            raise ValueError("Check the Codex connection first")
        if bb_desktop_mode():
            current = self.locate()
            if current is None or current.binary != self.binary:
                raise ValueError("The selected Codex installation changed. Check it again in Settings.")
        if web_search not in ("disabled", "live"):
            raise ValueError("Unknown Codex web search mode")
        env = self.environment(browser=browser)
        method = "api" if env["CODEX_HOME"] == str(self.root / "key-profile") else "chatgpt"
        command = [self.binary, "app-server", "--listen", "stdio://",
                   "-c", 'cli_auth_credentials_store="file"',
                   "-c", f'forced_login_method="{method}"', "-c", f'web_search="{web_search}"']
        for feature in DISABLED_FEATURES:
            command.extend(("-c", f"features.{feature}=false"))
        return CodexRpc(tuple(command), cwd=self.cwd, env=env, max_message_bytes=max_message_bytes)

    def _browser_rpc(self) -> CodexRpc:
        # Login and logout belong exclusively to the ChatGPT profile, even when an API
        # key is first in the queue.
        return self.rpc(browser=True) if self._using_key() else self.rpc()

    async def check(self) -> dict[str, Any]:
        async with self._lock:
            # Only a first check shows progress; an explicit re-check keeps the known state.
            if self.view["status"] == "unchecked":
                self.view["status"] = "checking"
            try:
                self.location = self.locate()
                self.binary = self.location.binary if self.location else None
                self.view["path"] = self.binary
                if self.binary is None:
                    self.view.update(status="missing", models=[], error="Codex is not installed")
                    return dict(self.view)
                env = self.environment()
                process = await asyncio.create_subprocess_exec(
                    self.binary, "--version", env=env, cwd=self.cwd,
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                )
                try:
                    async with asyncio.timeout(5):
                        out, _ = await process.communicate()
                finally:
                    if process.returncode is None:
                        process.kill()
                        await process.wait()
                version = out.decode(errors="replace").strip()
                self.view["version"] = version
                parsed = parse_codex_version(version)
                if parsed is None:
                    self.view.update(status="incompatible", models=[],
                                     error=f"Unrecognised Codex version output: {version[:80]}")
                    return dict(self.view)
                if parsed < MIN_CODEX_VERSION:
                    self.view.update(
                        status="incompatible", models=[],
                        error=(f"Codex {_dotted(parsed)} is outdated — version "
                               f"{_dotted(MIN_CODEX_VERSION)} or newer is required."))
                    return dict(self.view)
                using_key = self._using_key()
                async with self.rpc() as rpc:
                    account = await rpc.request("account/read", {"refreshToken": False})
                    if _account_type(account) != ("apiKey" if using_key else "chatgpt"):
                        self.view.update(status="signed_out", models=[], error=None)
                        return dict(self.view)
                    models: list[dict[str, Any]] = []
                    cursor = None
                    for _ in range(20):
                        page = await rpc.request("model/list", {"cursor": cursor, "limit": 100})
                        visible, cursor = _model_page(page)
                        models.extend(visible)
                        if cursor is None:
                            break
                    else:
                        raise ValueError("Model catalog too large")
                    self.view.update(status="connected", models=models, error=None)
                    if not using_key:
                        self._record_consent(True)
            except UnexpectedCodexReply as error:
                shown = parse_codex_version(str(self.view["version"] or ""))
                self.view.update(
                    status="incompatible", models=[],
                    error=(f"Codex {_dotted(shown) if shown else 'version'} replied to "
                           f"{error.method} in an unexpected format; SKAZ cannot use this version."))
            except Exception:
                self.view.update(status="error", models=[], error="Codex connection failed; no fallback")
            return dict(self.view)

    async def login(self, consent: bool) -> str:
        if consent is not True and not self.consented():
            raise ValueError("Subscription privacy consent is required")
        if self.view["status"] not in ("signed_out", "connected"):
            raise ValueError("Check compatible Codex installation first")
        async with self._lock:
            # Signing in again replaces a page the user may have closed.
            await self._abandon_login()
            rpc = self._browser_rpc()
            try:
                await rpc.__aenter__()
                result = await rpc.request("account/login/start", {"type": "chatgpt"})
                url = result["authUrl"]
                parsed = urlparse(url)
                if parsed.scheme != "https" or parsed.hostname != "auth.openai.com":
                    raise ValueError("Unexpected authorization origin")
                self._login = rpc
                self.view.update(login="pending", error=None)
                self._login_waiter = asyncio.create_task(self._wait_login(rpc))
                return str(url)
            except BaseException:
                await rpc.close()
                raise

    async def _wait_login(self, rpc: CodexRpc) -> None:
        outcome = "failed"
        try:
            async with asyncio.timeout(LOGIN_TIMEOUT_S):
                while True:
                    event = await rpc.next_event()
                    if event.get("method") == "account/login/completed":
                        params = event.get("params") or {}
                        # Codex's own error text is not shown: it is provider output.
                        outcome = "succeeded" if params.get("success") is True else "failed"
                        break
        except asyncio.CancelledError:
            outcome = "cancelled"
        except TimeoutError:
            outcome = "timed_out"
        except Exception:
            outcome = "failed"
        finally:
            await rpc.close()
            self._login = None
        if outcome != "succeeded":
            self.view.update(status="signed_out", models=[], login=outcome, error=LOGIN_FAILURES[outcome])
            return
        # Signed in: read the account and catalog now, so no manual check is needed.
        await self.check()
        if self.view["status"] == "signed_out":
            self.view.update(login="failed", error=LOGIN_FAILURES["failed"])
        else:
            self.view["login"] = "idle"

    async def logout(self) -> dict[str, Any]:
        await self.close()
        async with self._lock:
            if self.binary is None or bb_desktop_mode():
                self.location = self.locate()
                self.binary = self.location.binary if self.location else None
            async with self._browser_rpc() as rpc:
                await rpc.request("account/logout", {})
            self._record_consent(False)
            self.view.update(status="signed_out", models=[], error=None, login="idle")
        return dict(self.view)

    async def close(self) -> None:
        # The waiter may be cancelled before it ever ran, so record the outcome here too.
        if self._login is not None:
            self.view.update(
                status="signed_out", models=[], login="cancelled", error=LOGIN_FAILURES["cancelled"]
            )
        await self._abandon_login()

    async def _abandon_login(self) -> None:
        if self._login_waiter is not None and not self._login_waiter.done():
            self._login_waiter.cancel()
            await asyncio.gather(self._login_waiter, return_exceptions=True)
        if self._login is not None:
            await self._login.close()
            self._login = None
