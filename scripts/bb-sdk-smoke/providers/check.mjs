import assert from 'node:assert/strict';
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const PLUGINS = {
  'provider-codex': ['codex'],
  'provider-claude-code': ['claude-code'],
  'provider-acp': ['acp-hermes-agent', 'acp-opencode'],
};
const STABLE_VERSION = '0.51.0';
const CANDIDATE_VERSION = '0.51.1-nightly.48446888482.1';

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function readBundledPluginVersions(packageDir) {
  const versions = new Map();
  for (const id of Object.keys(PLUGINS)) {
    const pluginDir = join(packageDir, 'server/dist/builtin-plugins', id);
    const manifest = await readJson(join(pluginDir, 'package.json'));
    assert.equal(manifest.name, `bb-plugin-${id}`);
    for (const entry of [manifest.bb.server, manifest.bb.host]) {
      assert.match(entry, /^\.\/dist\/[^/]+\.js$/);
      const file = await stat(join(pluginDir, entry));
      assert.ok(file.isFile() && file.size > 0, `Missing bundle for ${id}/${entry}`);
    }
    versions.set(id, manifest.version);
  }
  return versions;
}

async function waitForPlugins(bb, versions) {
  const deadline = Date.now() + 45_000;
  let pending;
  while (Date.now() < deadline) {
    const { plugins } = await bb.plugins.list();
    const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]));
    pending = [];
    for (const [id, version] of versions) {
      const plugin = byId.get(id);
      if (plugin === undefined) {
        pending.push(`${id}=missing`);
        continue;
      }
      assert.equal(plugin.source, `builtin:${id}`);
      assert.equal(plugin.provenance, 'builtin');
      assert.equal(plugin.version, version);
      assert.ok(plugin.enabled, `${id} is disabled`);
      if (plugin.status === 'error') {
        assert.equal(plugin.statusDetail, 'not loaded', `${id} failed to start`);
      }
      if (plugin.status !== 'running') {pending.push(`${id}=${plugin.status}`);}
    }
    if (pending.length === 0) {
      assert.ok(!byId.has('memory'), 'The pristine profile auto-installed BB memory');
      return byId;
    }
    await delay(300);
  }
  throw new Error(`Timed out loading builtin providers (${pending.join(', ')})`);
}

const [packageArg, baseUrl, dataDir] = process.argv.slice(2);
assert.ok(packageArg && baseUrl && dataDir, 'Usage: check.mjs <bb-app directory> <loopback URL> <private BB data directory>');
assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
assert.notEqual(new URL(baseUrl).port, '38886', 'Use the private loopback port from runtime-probe.py');
assert.ok(process.versions.electron, 'Run this probe with ELECTRON_RUN_AS_NODE=1 and Electron');
const packageDir = await realpath(packageArg);
const { name, version } = await readJson(join(packageDir, 'package.json'));
assert.equal(name, 'bb-app');
assert.ok([STABLE_VERSION, CANDIDATE_VERSION].includes(version), `Unexpected bb-app version ${version}`);

assert.ok(process.env.BB_DATA_DIR, 'Run with the private BB_DATA_DIR from runtime-probe.py');
const privateDataDir = await realpath(dataDir);
assert.equal(await realpath(process.env.BB_DATA_DIR), privateDataDir);
const workDir = await realpath(process.cwd());
assert.equal(dirname(privateDataDir), workDir, 'The BB directory must be inside the disposable runtime profile');
assert.equal(await realpath(process.env.HOME), join(workDir, 'home'));
assert.equal(process.env.BB_SERVER_URL, baseUrl);
const marker = await readJson(join(privateDataDir, 'bb-app-runtime.json'));
assert.equal(marker.serverUrl, baseUrl);
assert.equal(marker.version, version);
assert.equal(await realpath(marker.entryPath), join(packageDir, 'dist/bb-app.js'));
assert.ok(Number.isSafeInteger(marker.pid) && marker.pid > 0, 'Invalid launcher PID');
process.kill(marker.pid, 0);

const versions = await readBundledPluginVersions(packageDir);
const { BBSdk } = await import(pathToFileURL(join(packageDir, 'dist/index.js')).href);
const bb = new BBSdk({ baseUrl, timeoutMs: 12_000 });
let access = { via: 'loopback' };
if (version === CANDIDATE_VERSION) {
  const { via, requireSignIn } = await bb.experimental_access.session();
  assert.equal(via, 'local', 'The stock SDK must authenticate with the private profile');
  access = { via, requireSignIn };
  if (requireSignIn) {
    const anonymous = await fetch(`${baseUrl}/api/v1/plugins`, {
      redirect: 'error', signal: AbortSignal.timeout(2000),
    });
    await anonymous.body?.cancel();
    assert.equal(anonymous.status, 401, 'Protected provider plugin discovery accepted an anonymous request');
    access.anonymousHttp = anonymous.status;
  }
}

const plugins = await waitForPlugins(bb, versions);
const catalog = new Map((await bb.providers.catalog()).map((provider) => [provider.id, provider]));
const hosts = await bb.hosts.list();
assert.equal(hosts.length, 1, 'Expected exactly one local BB host');
const [host] = hosts;
assert.equal(host.status, 'connected');
const providers = await Promise.all(Object.entries(PLUGINS).flatMap(([pluginId, ids]) =>
  ids.map(async (id) => {
    const plugin = plugins.get(pluginId);
    assert.ok(plugin.providerIds.includes(id), `${pluginId} omitted ${id}`);
    const entry = catalog.get(id);
    assert.ok(entry, `Provider catalog omitted ${id}`);
    assert.equal(entry.pluginId, pluginId);
    assert.equal(entry.pluginEnabled, true);
    assert.equal(entry.enabled, true);
    assert.equal(entry.available, true);
    assert.ok(entry.info, `Provider catalog omitted registered metadata for ${id}`);
    const { providers: [state] } = await bb.system.providerStates({ hostId: host.id, providerId: id });
    return {
      id, pluginId, pluginVersion: plugin.version,
      availableInCatalog: entry.available,
      installationCapability: entry.info.maintenance.installation,
      health: state?.status ?? null,
      canInstall: state?.canInstall ?? null,
    };
  }),
));
process.stdout.write(JSON.stringify({
  bbApp: version, electron: process.versions.electron, abi: process.versions.modules,
  access, providers,
}, null, 2) + "\n");
