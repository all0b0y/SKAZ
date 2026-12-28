"""Restart the disposable BB nightly around two real OpenCode citation turns."""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import shutil
import signal
import socket
import sqlite3
import subprocess
import tempfile
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import ProxyHandler, build_opener

LOOPBACK = "127.0.0.1"
MODEL = "opencode/deepseek-v4.1-flash-free"
PROVIDER = "acp-opencode"
NIGHTLY = "0.51.1-nightly.48446888482.1"
DIR = Path(__file__).resolve().parent
POLICY = DIR.parents[2] / "electron" / "bbRuntimePolicy.ts"
HTTP = build_opener(ProxyHandler({}))
PREPARE_POLICY_SCRIPT = """
import { pathToFileURL } from 'node:url';
const [modulePath, dataDir, seed] = process.argv.slice(1);
const { prepareBbPolicy } = await import(pathToFileURL(modulePath).href);
prepareBbPolicy(dataDir, seed);
"""
CHECK_SDK_SCRIPT = """
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
const [sdkPath, baseUrl] = process.argv.slice(1);
const { BBSdk } = await import(pathToFileURL(sdkPath).href);
const sdk = new BBSdk({ baseUrl, timeoutMs: 3000 });
const access = await sdk.experimental_access.session();
if (access.via !== 'local' || access.requireSignIn !== true) process.exit(1);
const deadline = Date.now() + 12_000;
while (Date.now() < deadline) {
  const hosts = await sdk.hosts.list();
  if (hosts.length === 1 && hosts[0].status === 'connected') process.exit(0);
  await delay(200);
}
process.exit(1);
"""


def listen_ports() -> tuple[int, ...]:
    with contextlib.ExitStack() as stack:
        ports = []
        for _ in range(5):
            listener = stack.enter_context(socket.socket())
            listener.bind((LOOPBACK, 0))
            ports.append(listener.getsockname()[1])
        return tuple(ports)


def prepare_profile(node: Path, data_dir: Path, seed: Path, env: dict[str, str]) -> None:
    prepared = subprocess.run(
        [node, "--input-type=module", "--eval", PREPARE_POLICY_SCRIPT, POLICY, data_dir, seed],
        cwd=data_dir, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, timeout=10, check=False,
    )
    if prepared.returncode != 0:
        raise RuntimeError("BB_POLICY_PREPARATION_FAILED")
    database_uri = (data_dir / "bb.db").as_uri() + "?mode=ro"
    with contextlib.closing(sqlite3.connect(database_uri, uri=True)) as database:
        owner_verified, = database.execute(
            "SELECT COUNT(*) = 1 AND COUNT(CASE WHEN display_name = 'Owner' AND "
            "length(id) = 36 AND substr(id, 1, 4) = 'usr_' THEN 1 END) = 1 FROM users",
        ).fetchone()
    if not owner_verified:
        raise RuntimeError("PRIVATE_BB_OWNER_MISSING")


def wait_ready(proc: subprocess.Popen, data_dir: Path, origin: str, launcher: Path) -> None:
    deadline = time.monotonic() + 35
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError("BB_LAUNCHER_EXITED")
        try:
            runtime = json.loads((data_dir / "bb-app-runtime.json").read_text())
            if (
                runtime["pid"] == proc.pid
                and runtime["serverUrl"] == origin
                and runtime["version"] == NIGHTLY
                and Path(runtime["entryPath"]) == launcher
            ):
                with HTTP.open(origin + "/health", timeout=1) as health:
                    if health.status == 200:
                        try:
                            with HTTP.open(origin + "/api/v1/hosts", timeout=1):
                                raise RuntimeError("ANONYMOUS_BB_HOSTS_ACCEPTED")
                        except HTTPError as rejected:
                            if rejected.code == 401:
                                return
        except (OSError, ValueError, KeyError):
            pass
        time.sleep(0.2)
    raise RuntimeError("PRIVATE_BB_STARTUP_DEADLINE")


def check_stock_sdk(node: Path, sdk: Path, origin: str, env: dict[str, str], root: Path) -> None:
    checked = subprocess.run(
        [node, "--input-type=module", "--eval", CHECK_SDK_SCRIPT, sdk, origin],
        cwd=root, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, timeout=20, check=False,
    )
    if checked.returncode != 0:
        raise RuntimeError("PRIVATE_BB_STOCK_SDK_CHECK_FAILED")


def stop_owned(proc: subprocess.Popen) -> int:
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=14)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(timeout=5)
    return proc.returncode


def stage(
    args: argparse.Namespace, root: Path, env: dict[str, str], sdk: Path, data_dir: Path,
    ports: tuple[int, int], phase: str, seed: Path,
) -> int:
    server, daemon = ports
    origin = f"http://{LOOPBACK}:{server}"
    launcher_entry = sdk.parent / "bb-app.js"
    prepare_profile(args.node, data_dir, seed, env)
    launcher = [
        args.electron, launcher_entry, "--data-dir", data_dir,
        "--server-bind-host", LOOPBACK, "--server-port", str(server), "--host-daemon-port", str(daemon),
        "--no-in-app-updates", "--bundled",
    ]
    proc = subprocess.Popen(
        launcher, cwd=root, env={**env, "ELECTRON_RUN_AS_NODE": "1", "NODE_ENV": "production"},
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    try:
        wait_ready(proc, data_dir, origin, launcher_entry)
        check_stock_sdk(args.node, sdk, origin, env, root)
        print(json.dumps({
            "phase": "reconnect-private-startup", "boot": phase, "version": NIGHTLY, "health": 200,
            "anonymousProtected": 401, "stockSdk": "local", "connectedHosts": 1, "ownerVerified": True,
        }), flush=True)
        if args.preflight_only:
            return 0
        probe = subprocess.Popen(
            [
                args.node, DIR / "run.mjs", "--provider", PROVIDER, "--model", MODEL, "--live",
                "--phase", "citation", "--reconnect-stage", phase,
            ],
            cwd=root, env={
                **env, "BB_SERVER_URL": origin, "SKAZ_BB_SDK_FILE": str(sdk),
                "SKAZ_BB_FIXTURE_PYTHON": str(args.python), "PYTHONPATH": str(args.backend),
                "PYTHONDONTWRITEBYTECODE": "1",
            },
            start_new_session=True, stderr=subprocess.DEVNULL,
        )
        try:
            return probe.wait(timeout=140)
        except subprocess.TimeoutExpired:
            os.killpg(probe.pid, signal.SIGKILL)
            probe.wait(timeout=5)
            raise RuntimeError("RECONNECT_STAGE_DEADLINE") from None
    finally:
        exited = stop_owned(proc)
        if exited != 0:
            raise RuntimeError("BB_SHUTDOWN_FAILED")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("electron", "sdk", "node", "opencode", "python", "backend"):
        parser.add_argument("--" + option, required=True, type=Path)
    parser.add_argument("--toolchain", type=Path)
    parser.add_argument("--preflight-only", action="store_true")
    args = parser.parse_args()
    sdk = args.sdk.resolve(strict=True)
    package = json.loads((sdk.parent.parent / "package.json").read_text())
    if package["name"] != "bb-app" or package["version"] != NIGHTLY:
        parser.error("Expected the pinned bb-app nightly")
    seed = sdk.parents[3] / "bb-policy.db"
    if not seed.is_file():
        parser.error("The pinned runtime must include the shipped bb-policy.db alongside node_modules")

    with tempfile.TemporaryDirectory(prefix="skaz-bb-s7-", dir="/private/tmp") as disposable:
        root = Path(disposable)
        data_dir, home, temp, xdg = (root / name for name in ("bb", "home", "tmp", "xdg"))
        for directory in (data_dir, home, temp, xdg / "runtime"):
            directory.mkdir(parents=True, mode=0o700)
        if args.toolchain is not None:
            if args.toolchain.name != "toolchain-0.28.2-4.3.0-4.3.0-4.3.0":
                parser.error("Expected the pinned BB toolchain cache")
            shutil.copytree(args.toolchain, data_dir / "plugins" / args.toolchain.name, symlinks=True)
        env = {
            "HOME": str(home), "TMPDIR": str(temp), "BB_DATA_DIR": str(data_dir),
            "XDG_CACHE_HOME": str(xdg / "cache"), "XDG_CONFIG_HOME": str(xdg / "config"),
            "XDG_DATA_HOME": str(xdg / "data"), "XDG_STATE_HOME": str(xdg / "state"),
            "XDG_RUNTIME_DIR": str(xdg / "runtime"),
            "PATH": f"{args.opencode.parent}:{args.node.parent}:/usr/bin:/bin:/usr/sbin:/sbin",
            "OPENCODE_DISABLE_AUTOUPDATE": "true", "DISABLE_TELEMETRY": "1", "BB_TELEMETRY": "false",
        }
        first_server, first_daemon, second_server, second_daemon, opencode_port = listen_ports()
        if opencode_port == 49374:
            raise RuntimeError("DEFAULT_OPENCODE_PORT_SELECTED")
        service = [args.opencode, "service"]
        quiet = {"cwd": root, "env": env, "stdout": subprocess.DEVNULL,
                 "stderr": subprocess.DEVNULL, "timeout": 10}
        if not args.preflight_only and subprocess.run(
            [*service, "set", "port", str(opencode_port)], **quiet, check=False,
        ).returncode:
            raise RuntimeError("OPENCODE_PRIVATE_PORT_CONFIGURATION_FAILED")
        try:
            initial = stage(args, root, env, sdk, data_dir, (first_server, first_daemon), "initial", seed)
            if initial:
                return initial
            return stage(args, root, env, sdk, data_dir, (second_server, second_daemon), "resume", seed)
        finally:
            if not args.preflight_only:
                subprocess.run([*service, "stop"], **quiet, check=False)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, RuntimeError, subprocess.SubprocessError) as failure:
        code = str(failure) if isinstance(failure, RuntimeError) else type(failure).__name__
        print(json.dumps({"phase": "reconnect-supervisor", "ok": False, "code": code}), flush=True)
        raise SystemExit(1) from None
