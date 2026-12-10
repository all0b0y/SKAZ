import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { clientFactory, restore, runProbe } from "./probe.mjs";

const HOST = "127.0.0.1";
const STARTUP_TIMEOUT = 30_000;

async function ports() {
  const opened = [];
  try {
    for (let index = 0; index < 2; index += 1) {
      const reservation = createServer();
      const listening = once(reservation, "listening");
      reservation.listen(0, HOST);
      await listening;
      opened.push(reservation);
    }
    return opened.map((reservation) => reservation.address().port);
  } finally {
    await Promise.all(opened.map((reservation) =>
      new Promise((resolve, reject) => {
        reservation.close((error) => error ? reject(error) : resolve());
      })));
  }
}

async function inspectRuntime({ dataDir, child, entryPath, baseUrl, version }) {
  const record = JSON.parse(await readFile(join(dataDir, "bb-app-runtime.json"), "utf8"));
  assert.equal(record.entryPath, entryPath, "Unexpected sidecar entry point");
  assert.equal(record.pid, child.pid, "Runtime belongs to a different process");
  assert.equal(record.version, version, "Unexpected sidecar version");
  assert.equal(record.serverUrl, baseUrl.origin, "Runtime has a different server URL");

  try {
    const secret = (await readFile(join(dataDir, "local-access-token"), "utf8")).trim();
    assert.ok(/^\S+$/.test(secret), "Invalid local access token file");
    return "Bearer bbl_" + secret;
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
    // 0.51.0 predates the config-local token. The launcher marker is verified above.
    assert.equal(version, "0.51.0", "This runtime did not create its local access token");
    return null;
  }
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

async function waitForGroupExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (signalGroup(pid, 0)) {
    if (Date.now() >= deadline) {
      return false;
    }
    await delay(50);
  }
  return true;
}

async function stopRemainingGroup(pid, status) {
  try {
    if (!signalGroup(pid, "SIGTERM")) {
      return false;
    }
    if (!await waitForGroupExit(pid, 2000)) {
      signalGroup(pid, "SIGKILL");
      if (!await waitForGroupExit(pid, 2000)) {
        throw new Error("group remained after SIGKILL");
      }
    }
    return true;
  } catch (error) {
    throw new Error("Could not clean up the owned sidecar process group (" + status + "): " + error.message, {
      cause: error,
    });
  }
}

async function stopSidecar(child, exited) {
  if (!child.pid) {
    return;
  }
  const wasRunning = child.exitCode === null && child.signalCode === null;
  if (wasRunning) {
    child.kill("SIGINT");
  }
  const outcome = await Promise.race([exited, delay(15_000, null, { ref: false })]);
  const status = outcome ? (outcome.signal ?? "exit code " + outcome.code) : "shutdown deadline";
  if (await stopRemainingGroup(child.pid, status)) {
    throw new Error("Sidecar left owned processes after shutdown or early exit (" + status + ")");
  }
  if (outcome === null) {
    throw new Error("Sidecar exceeded its shutdown deadline");
  }
  if (!wasRunning || outcome.code !== 0) {
    throw new Error("Sidecar exited prematurely or failed to shut down cleanly (" + status + ")");
  }
}

async function withSidecar(config, run) {
  const { BBSdk, root, workspace, dataDir, homeDir, entryPath, version } = config;
  const [serverPort, daemonPort] = await ports();
  const baseUrl = new URL("http://" + HOST + ":" + serverPort);
  const launchLog = createWriteStream(join(root, "launcher.log"), { flags: "a", mode: 0o600 });
  const child = spawn(process.execPath, [
    entryPath,
    "--data-dir", dataDir,
    "--server-bind-host", HOST,
    "--server-port", String(serverPort),
    "--host-daemon-port", String(daemonPort),
    "--no-in-app-updates",
    "--bundled",
  ], {
    cwd: workspace,
    detached: true,
    env: {
      HOME: homeDir,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      TMPDIR: root,
      BB_TELEMETRY: "false",
      NO_COLOR: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.pipe(launchLog, { end: false });
  child.stderr.pipe(launchLog, { end: false });
  const exited = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const ready = new Promise((resolve, reject) => {
    let lastOutput = "";
    child.once("error", reject);
    child.stdout.on("data", (chunk) => {
      lastOutput = (lastOutput + chunk.toString()).slice(-1024);
      if (lastOutput.includes("bb is ready")) {
        resolve(true);
      }
    });
  });

  try {
    const started = await Promise.race([
      ready,
      exited,
      delay(STARTUP_TIMEOUT, null, { ref: false }),
    ]);
    if (started !== true) {
      const reason = started ? started.signal ?? "exit code " + started.code : "startup deadline";
      throw new Error("Sidecar failed to report readiness (" + reason + ")");
    }
    const auth = await inspectRuntime({ dataDir, child, entryPath, baseUrl, version });
    return await run(clientFactory(BBSdk, baseUrl, auth));
  } finally {
    try {
      await stopSidecar(child, exited);
    } finally {
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      launchLog.end();
      await finished(launchLog);
    }
  }
}

assert.ok(process.platform === "darwin" || process.platform === "linux", "Requires POSIX process groups");
const relativePackage = process.argv[2];
assert.ok(relativePackage && process.argv.length === 3, "Usage: node run-local.mjs <installed-bb-app-directory>");
const packageDir = await realpath(relativePackage);
const metadata = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
assert.equal(metadata.name, "bb-app", "Expected the installed official bb-app package");

const root = await realpath(await mkdtemp(join(tmpdir(), "skaz-bb-s6-")));
assert.equal((await stat(root)).mode & 0o077, 0, "Expected an exclusive temporary directory");
const workspace = join(root, "Agent Workspace", "Background");
const dataDir = join(root, "data");
const homeDir = join(root, "home");
await Promise.all([workspace, dataDir, homeDir].map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
assert.equal(await realpath(workspace), workspace);

try {
  const { BBSdk } = await import(pathToFileURL(join(packageDir, "dist", "index.js")).href);
  assert.equal(typeof BBSdk, "function");
  const entryPath = await realpath(join(packageDir, "dist", "bb-app.js"));
  const config = { BBSdk, dataDir, entryPath, homeDir, root, version: metadata.version, workspace };
  const result = await withSidecar(config, (makeClient) => runProbe(makeClient, root, workspace));
  const persisted = await withSidecar(config, (makeClient) => restore(makeClient, root));
  process.stdout.write(JSON.stringify({ bbApp: metadata.version, root, ...result, ...persisted }, null, 2) + "\n");
} catch (error) {
  process.stderr.write(`S6 evidence and logs: ${root}\n`);
  process.stderr.write(`${String(error)}\n`);
  process.exitCode = 1;
}
