"""Boot and stop the published bb sidecar under Electron on an isolated Mac."""

import argparse
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.request import ProxyHandler, build_opener

LOOPBACK_ONLY = """
(version 1)
(allow default)
(deny network*)
(allow network-bind (local ip "localhost:*"))
(allow network-inbound (local ip "localhost:*"))
(allow network-outbound (remote ip "localhost:*"))
"""
LOOPBACK_OPENER = build_opener(ProxyHandler({}))
SANDBOX = ["/usr/bin/sandbox-exec", "-p", LOOPBACK_ONLY]
BASE_PATH = "/usr/bin:/bin:/usr/sbin:/sbin"


def get_health(port):
    try:
        with LOOPBACK_OPENER.open(f"http://127.0.0.1:{port}/health", timeout=2) as result:
            return result.status == 200
    except OSError:
        return False


def has_listener(port):
    with socket.socket() as client:
        client.settimeout(1)
        return client.connect_ex(("127.0.0.1", port)) == 0


def verify_runtime_marker(data, server_url, launcher, owns_pid):
    try:
        marker = json.loads((data / "bb-app-runtime.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        return False
    if (marker.get("serverUrl", "").rstrip("/") != server_url
            or Path(marker.get("entryPath", "")).resolve() != launcher.resolve()
            or not owns_pid(marker.get("pid"))):
        raise RuntimeError("bb runtime marker does not identify the spawned launcher")
    return True


def reserve_ports():
    with socket.socket() as server, socket.socket() as daemon:
        server.bind(("127.0.0.1", 0))
        daemon.bind(("127.0.0.1", 0))
        return server.getsockname()[1], daemon.getsockname()[1]


def direct_children(pid):
    processes = subprocess.check_output(["/bin/ps", "-axo", "pid=,ppid="], text=True, timeout=3)
    return {int(child) for child, parent in map(str.split, processes.splitlines()) if int(parent) == pid}


def is_running(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


def wait_for_session(process, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        process.poll()
        try:
            os.killpg(process.pid, 0)
        except ProcessLookupError:
            return True
        time.sleep(0.1)
    return False


def stop_session(process, *, launcher_only_first):
    if launcher_only_first and process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            pass
        if wait_for_session(process, 1):
            return True

    for shutdown_signal in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(process.pid, shutdown_signal)
        except ProcessLookupError:
            process.wait(timeout=3)
            return False
        if wait_for_session(process, 3):
            return False
    raise RuntimeError(f"Process group {process.pid} remained after bounded shutdown")


def wait_until(probe, process, description, timeout=60):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"bb launcher exited {process.returncode} before {description}")
        value = probe()
        if value:
            return value
        time.sleep(0.25)
    raise TimeoutError(f"bb timed out waiting for {description}")


def isolated_env(workdir):
    home = workdir / "home"
    home.mkdir()
    return {
        "PATH": BASE_PATH,
        "HOME": str(home),
        "TMPDIR": str(workdir),
        "BB_TELEMETRY": "false",
        "NODE_ENV": "production",
    }


@contextmanager
def neighbor_bb(npx, runtime, workdir):
    if not npx:
        yield
        return

    with socket.socket() as server, socket.socket() as daemon:
        server.bind(("127.0.0.1", 38886))
        daemon.bind(("127.0.0.1", 38887))
    neighbor_dir = workdir / "neighbor"
    neighbor_dir.mkdir()
    env = {
        **isolated_env(neighbor_dir),
        "PATH": f"{npx.parent}:{BASE_PATH}",
        "npm_config_userconfig": "/dev/null",
        "npm_config_update_notifier": "false",
    }
    with (neighbor_dir / "launcher.log").open("w") as log:
        neighbor = subprocess.Popen(
            [*SANDBOX, npx, "--offline", "--", "bb-app", "--no-in-app-updates", "--bundled"],
            cwd=runtime, env=env, stdout=log, stderr=log, start_new_session=True,
        )
        owns_ports = False
        try:
            data = neighbor_dir / "home" / ".bb"
            launcher = runtime / "node_modules" / "bb-app" / "dist" / "bb-app.js"

            def owns_pid(pid):
                try:
                    return isinstance(pid, int) and pid > 0 and os.getpgid(pid) == neighbor.pid
                except ProcessLookupError:
                    return False

            wait_until(lambda: verify_runtime_marker(data, "http://127.0.0.1:38886", launcher, owns_pid),
                       neighbor, "neighbor bb runtime marker")
            owns_ports = True
            wait_until(lambda: get_health(38886), neighbor, "neighbor bb /health")
            print("Neighbor npx bb-app is healthy on default port 38886", flush=True)
            yield
            if neighbor.poll() is not None or not get_health(38886):
                raise RuntimeError("Packaged runtime shutdown affected neighbor bb")
            print("Neighbor bb stayed healthy through packaged runtime shutdown", flush=True)
        finally:
            stop_session(neighbor, launcher_only_first=False)
            if owns_ports and any(map(has_listener, (38886, 38887))):
                raise RuntimeError("Neighbor test listeners remain after shutdown")


def run_probe(electron, runtime, workdir, check_sdk_session, check_providers, check_mcp):
    data = workdir / "bb-data"
    env = {**isolated_env(workdir), "ELECTRON_RUN_AS_NODE": "1"}
    server_port, daemon_port = reserve_ports()
    base_url = f"http://127.0.0.1:{server_port}"
    runner = [*SANDBOX, str(electron)]
    package = runtime / "node_modules" / "bb-app"
    launcher = package / "dist" / "bb-app.js"
    boot = [
        *runner,
        str(launcher),
        "--data-dir", str(data),
        "--server-bind-host", "127.0.0.1",
        "--server-port", str(server_port),
        "--host-daemon-port", str(daemon_port),
        "--no-in-app-updates",
        "--bundled",
    ]
    cli = [*runner, str(package / "dist" / "bb.js")]
    cli_env = {**env, "BB_DATA_DIR": str(data), "BB_SERVER_URL": base_url}

    versions = json.loads(subprocess.check_output([
        *runner, "-p", "JSON.stringify({electron:process.versions.electron,node:process.versions.node,abi:process.versions.modules,napi:process.versions.napi})",
    ], env=env, text=True, timeout=10))
    if (versions["electron"], versions["node"], versions["abi"]) != ("44.9.3", "24.22.0", "149"):
        raise RuntimeError(f"Unexpected Electron runtime for SKAZ 0.4.2: {versions}")
    print(json.dumps(versions), flush=True)
    subprocess.run([
        *runner, "-e", ("require('node:net').connect(443,'192.0.2.1').on('error',({code})=>{"
        "if(code !== 'EPERM' && code !== 'EACCES') throw Error('expected blocked egress, got '+code);"
        "console.log('Non-loopback egress denied: '+code);"
        "}).on('connect',()=>process.exit(1));"),
    ], env=env, check=True, timeout=5)
    scripts = Path(__file__).resolve().parent
    subprocess.run([
        *runner, scripts / "runtime-native.mjs", package,
    ], cwd=workdir, env=env, check=True, timeout=15)
    with (workdir / "launcher.log").open("w") as log:
        process = subprocess.Popen(boot, cwd=workdir, env=env, stdout=log, stderr=log, start_new_session=True)
        children = set()
        owns_ports = False
        try:
            started = time.monotonic()
            wait_until(lambda: verify_runtime_marker(data, base_url, launcher, lambda pid: pid == process.pid),
                       process, "runtime marker")
            owns_ports = True
            wait_until(lambda: get_health(server_port), process, "server /health")
            print(f"Server healthy on {base_url} after {time.monotonic() - started:.2f}s", flush=True)

            def connected():
                result = subprocess.run(
                    [*cli, "machine", "list", "--json"], cwd=workdir, env=cli_env,
                    capture_output=True, timeout=10, text=True, check=False,
                )
                if result.returncode:
                    return False
                machines = json.loads(result.stdout)
                if len(machines) == 1 and machines[0]["status"] == "connected":
                    return machines[0]
                return False

            wait_until(connected, process, "one connected local host daemon")
            children = direct_children(process.pid)
            if len(children) != 2:
                raise RuntimeError(f"Expected two managed processes, got {sorted(children)}")
            print(f"Host daemon connected after {time.monotonic() - started:.2f}s, "
                  f"managed children {sorted(children)}", flush=True)
            if check_sdk_session:
                subprocess.run([
                    *runner, scripts / "sdk-session.mjs", package,
                ], cwd=workdir, env=cli_env, check=True, timeout=60)
                print(f"SDK auth and realtime checks completed after {time.monotonic() - started:.2f}s", flush=True)
            if check_providers:
                subprocess.run([
                    *runner, scripts / "providers" / "check.mjs", package, base_url, data,
                ], cwd=workdir, env=cli_env, check=True, timeout=65)
            if check_mcp:
                fixture_node = shutil.which("node")
                if fixture_node is None:
                    raise RuntimeError("The synthetic ACP peer needs Node on the test machine")
                fixture_env = {
                    **cli_env,
                    "SKAZ_BB_SDK_FILE": str(package / "dist" / "index.js"),
                    "SKAZ_BB_FIXTURE_PYTHON": sys.executable,
                    "SKAZ_BB_FIXTURE_EXECUTABLE": str(electron),
                    "PYTHONPATH": str(scripts.parents[1] / "backend" / "src"),
                    "PYTHONDONTWRITEBYTECODE": "1",
                }
                for transport_args in ([], ["--stdio"]):
                    subprocess.run([*SANDBOX, fixture_node, scripts / "mcp" / "probe-live.mjs", *transport_args],
                                   cwd=workdir, env=fixture_env, check=True, timeout=90)
        finally:
            exited_gracefully = stop_session(process, launcher_only_first=True)
            if owns_ports and any(map(has_listener, (server_port, daemon_port))):
                raise RuntimeError("Packaged runtime listeners remain after shutdown")

    if not exited_gracefully or process.returncode != 0 or any(map(is_running, children)):
        raise RuntimeError(f"bb processes still running or launcher exit {process.returncode}")
    print("SIGTERM shutdown returned 0, both managed children exited, /health closed", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("electron", type=Path, help="Absolute path to the Electron executable")
    parser.add_argument("runtime", type=Path, help="Directory containing node_modules/bb-app")
    parser.add_argument("workdir", type=Path, help="Directory for the isolated profile and logs")
    parser.add_argument("--check-sdk-session", action="store_true")
    parser.add_argument("--check-providers", action="store_true")
    parser.add_argument("--check-mcp", action="store_true",
                        help="Test a real MCP read with the local synthetic ACP peer and the active SKAZ Python")
    parser.add_argument("--neighbor-npx", type=Path, help="Absolute path to npx next to its Node executable")
    parser.add_argument("--neighbor-runtime", type=Path, help="Runtime used by the synthetic default-profile neighbor")
    options = parser.parse_args()
    if bool(options.neighbor_npx) != bool(options.neighbor_runtime):
        parser.error("--neighbor-npx and --neighbor-runtime must be used together")
    workdir = Path(tempfile.mkdtemp(prefix="runtime-", dir=options.workdir)).resolve()
    print(f"Probe evidence: {workdir}", flush=True)
    with neighbor_bb(options.neighbor_npx, options.neighbor_runtime, workdir):
        run_probe(options.electron.resolve(), options.runtime.resolve(), workdir,
                  options.check_sdk_session or options.check_mcp, options.check_providers, options.check_mcp)


if __name__ == "__main__":
    main()
