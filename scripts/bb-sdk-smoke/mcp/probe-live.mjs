import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { tmpdir } from "node:os";

const fixtureFolder = import.meta.dirname;
const pluginFolder = join(fixtureFolder, "plugin");
const baseUrl = new URL(process.env.BB_SERVER_URL);
assert.match(baseUrl.href, /^http:\/\/127\.0\.0\.1:\d+\/$/, "Expected an isolated loopback BB URL");
const dataDir = await realpath(process.env.BB_DATA_DIR);
const home = await realpath(process.env.HOME);
const tempRoots = await Promise.all([realpath(tmpdir()), realpath("/tmp")]);
for (const path of [dataDir, home]) {
  assert.ok(tempRoots.some((root) => {
    const child = relative(root, path);
    return child && !child.startsWith("..");
  }), "Use temporary data and home directories");
}
assert.ok(dataDir !== home && dirname(dataDir) === dirname(home), "Expected disposable sibling data and home");
assert.ok(process.env.SKAZ_BB_SDK_FILE, "Declare the exact BB SDK entry");
const sdkFile = await realpath(process.env.SKAZ_BB_SDK_FILE);
const sdkPackage = JSON.parse(await readFile(join(dirname(sdkFile), "../package.json"), "utf8"));
assert.equal(sdkPackage.name, "bb-app");
assert.equal(sdkPackage.version, "0.51.1-nightly.48446888482.1");
const runtime = JSON.parse(await readFile(join(dataDir, "bb-app-runtime.json"), "utf8"));
assert.equal(new URL(runtime.serverUrl).href, baseUrl.href, "Runtime origin differs from requested origin");
assert.equal(runtime.version, sdkPackage.version, "Running BB version differs from SDK version");
assert.equal(await realpath(runtime.entryPath), join(dirname(sdkFile), "bb-app.js"), "Runtime differs from SDK package");
assert.ok(Number.isSafeInteger(runtime.pid) && runtime.pid > 1, "Missing valid BB launcher PID");
process.kill(runtime.pid, 0);
const workspace = resolve(dataDir, "../Agent Workspace");
const options = process.argv.slice(2);
assert.ok(options.every(value => value === "--fresh" || value === "--stdio"), "Unknown probe argument");
const stdio = options.includes("--stdio");
const pluginId = "skaz-mcp-spike";
const fixtureId = stdio ? "skaz-s2-stdio" : "skaz-s2-fixture";
const provider = "acp-" + fixtureId;
const manifest = JSON.parse(await readFile(join(pluginFolder, "package.json"), "utf8"));
const pluginPath = "path:" + await realpath(pluginFolder);
function verifyPlugin(plugin) {
  assert.equal(plugin?.id, pluginId, "Unexpected plugin identity");
  assert.equal(plugin.source, pluginPath, "Unexpected source for fixture plugin");
  assert.equal(plugin.version, manifest.version, "Unexpected version for fixture plugin");
}
const { BBSdk } = await import(sdkFile);
const sdk = new BBSdk({ baseUrl: baseUrl.origin, timeoutMs: 15_000 });
let python;
let stage = "list";
try {
  const list = () => sdk.plugins.list();
  const check = (records) => records.plugins.find(({ id }) => id === pluginId);
  const prior = check(await list());
  stage = "install";
  if (prior) {
    verifyPlugin(prior);
  }
  if (prior && options.includes("--fresh")) {
    await sdk.plugins.remove({ pluginId });
  }
  if (!prior || options.includes("--fresh")) {
    const plugin = await sdk.plugins.install({ source: pluginPath });
    verifyPlugin(plugin);
    assert.equal(plugin.status, "running");
    process.stdout.write(JSON.stringify({ pathInstall: true, id: plugin.id, status: plugin.status }) + "\n");
  } else {
    process.stdout.write(JSON.stringify({ pathAlreadyRegistered: true, id: prior.id, status: prior.status }) + "\n");
  }
  stage = "register synthetic provider";
  const settings = await sdk.plugins.getSettings({ pluginId: "provider-acp" });
  const saved = Array.isArray(settings.values.customAgents) ? settings.values.customAgents
    : JSON.parse(settings.values.customAgents || "[]");
  const fixture = {
    id: fixtureId, displayName: "SKAZ S2 synthetic ACP fixture",
    command: process.execPath, args: [fixtureFolder + "/fixture-acp.mjs",
      ...(stdio ? ["--stdio", await realpath(process.env.SKAZ_BB_FIXTURE_EXECUTABLE), dirname(dirname(sdkFile))] : [])],
  };
  await sdk.plugins.updateSettings({
    pluginId: "provider-acp",
    values: { customAgents: JSON.stringify([...saved.filter(({ id }) => id !== fixture.id), fixture]) },
  });
  stage = "project/thread allocation";
  await mkdir(workspace, { recursive: true });
  const [host] = await sdk.hosts.list();
  assert.ok(host?.id, "Isolated BB host is missing");
  const project = await sdk.projects.create({
    name: "S2 synthetic MCP", source: { hostId: host.id, type: "local_path", path: workspace },
  });
  const thread = await sdk.threads.spawn({
    projectId: project.id, providerId: provider, model: "s2-fixture", permissionMode: "accept-edits",
    environment: { type: "host", hostId: host.id, workspace: { type: "unmanaged", path: workspace } },
    prompt: "SKAZ MCP fixture binding placeholder", sendAt: Date.now() + 120_000, visibility: "hidden",
  });
  stage = "fixture listen";
  python = spawn(process.env.SKAZ_BB_FIXTURE_PYTHON ?? "python3", [
    fixtureFolder + "/fixture.py", "--bb-data-dir", process.env.BB_DATA_DIR, "--thread", thread.id,
    "--project", project.id, "--host", host.id, "--provider", provider,
  ], { stdio: ["ignore", "pipe", "inherit"], env: process.env });
  const reader = createInterface({ input: python.stdout });
  const [ready] = await Promise.race([
    once(reader, "line", { signal: AbortSignal.timeout(6000) }),
    once(reader, "close").then(() => []),
  ]);
  reader.close();
  const materialId = /source (mat-[a-zA-Z0-9_-]+):seg-1/.exec(ready ?? "")?.[1];
  assert.ok(materialId, "Fixture readiness missing synthetic ref");
  stage = "load fixture configuration";
  const reloaded = check(await sdk.plugins.reload({ pluginId }));
  verifyPlugin(reloaded);
  assert.equal(reloaded.status, "running");
  process.stdout.write(JSON.stringify({ pluginReloaded: true, status: reloaded.status }) + "\n");
  stage = "dispatch synthetic ACP turn";
  const [queued] = await sdk.threads.queuedMessages.list({ threadId: thread.id });
  assert.ok(queued?.id, "Scheduled placeholder missing");
  await sdk.threads.queuedMessages.update({
    threadId: thread.id, queuedMessageId: queued.id, expectedUpdatedAt: queued.updatedAt,
    input: [{ type: "text", text: "SKAZ-MCP-SPIKE " + materialId }],
  });
  await sdk.threads.queuedMessages.send({ threadId: thread.id, queuedMessageId: queued.id, mode: "auto" });
  const terminal = await sdk.threads.events.wait({ threadId: thread.id, type: "turn/completed", waitMs: 15_000 });
  assert.equal(terminal?.data.status, "completed");
  const output = await sdk.threads.output({ threadId: thread.id });
  assert.equal(output.output, `SKAZ MCP ${stdio ? "STDIO" : "HTTP"} PASS ${materialId}:seg-1`);
  process.stdout.write(JSON.stringify({ syntheticAcp: true, transport: stdio ? "stdio-proxy" : "http", sourceLink: true,
    missingGrantRejected: stdio ? undefined : true, sdkDispatch: true, provider }) + "\n");
} catch (error) {
  process.stderr.write(JSON.stringify({ stage, error: error.name, status: error.status,
    message: error.message?.slice(0, 180) }) + "\n");
  process.exitCode = 1;
} finally {
  if (python && python.exitCode === null && python.signalCode === null) {
    const exited = once(python, "exit", { signal: AbortSignal.timeout(5000) });
    python.kill();
    try {
      await exited;
    } catch {
      if (python.exitCode === null && python.signalCode === null) {
        python.kill("SIGKILL");
      }
      process.stderr.write("MCP fixture did not exit within its shutdown deadline\n");
      process.exitCode = 1;
    }
  }
}
