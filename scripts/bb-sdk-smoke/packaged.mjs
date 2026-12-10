import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { _electron as electron } from 'playwright';
import { assertPackagedBootstrap } from './packaged-bootstrap.mjs';

const [appPath, receiptRoot, setupArgument] = process.argv.slice(2);
assert.ok(appPath && receiptRoot,
  'Usage: node scripts/bb-sdk-smoke/packaged.mjs <SKAZ.app> <receipt directory> [--install-codex | --install-opencode | OpenCode executable]');
const installOpenCode = setupArgument === '--install-opencode';
const installCodex = setupArgument === '--install-codex';
const openCodeExecutable = installOpenCode || installCodex ? undefined : setupArgument;
assert.equal(process.platform, 'darwin');
const support = await realpath(appPath);
assert.ok(!support.startsWith('/Applications/'), 'Pass the new build outside /Applications');
assert.ok(support.endsWith('/SKAZ.app'));

await mkdir(receiptRoot, { recursive: true });
const output = await mkdtemp(join(resolve(receiptRoot), 'packaged-'));
process.stdout.write(`Packaged smoke receipts: ${output}\n`);
const profileRoot = await realpath(await mkdtemp(join(output, 'profile-')));
const home = join(profileRoot, 'home');
const profile = join(profileRoot, 'user-data');
await mkdir(home);
const bins = join(profileRoot, 'bin');
await mkdir(bins);
if (openCodeExecutable) { await symlink(await realpath(openCodeExecutable), join(bins, 'opencode')); }
// Reject proxy-aware outbound HTTP while keeping Chromium's own sandbox active.
const rejectProxy = createServer((connection) => {
  connection.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
});
await new Promise((ready, reject) => {
  rejectProxy.once('error', reject);
  rejectProxy.listen(0, '127.0.0.1', ready);
});
rejectProxy.unref();
const proxy = `http://127.0.0.1:${rejectProxy.address().port}`;
const env = { HOME: home, CFFIXED_USER_HOME: home, TMPDIR: profileRoot, SHELL: '/bin/sh',
  PATH: `${bins}:/usr/bin:/bin:/usr/sbin:/sbin`, XDG_DATA_HOME: join(home, 'xdg-data'),
  XDG_CONFIG_HOME: join(home, 'xdg-config'), XDG_CACHE_HOME: join(home, 'xdg-cache'),
  HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy,
  NO_PROXY: installOpenCode || installCodex ? '127.0.0.1,localhost,registry.npmjs.org' : '127.0.0.1,localhost',
  NODE_USE_ENV_PROXY: '1' };
const executable = join(support, 'Contents/MacOS/SKAZ');
const resources = join(support, 'Contents/Resources');
const packageDir = join(resources, 'bb-runtime/node_modules/bb-app');
const runtimeVersion = '0.51.1-nightly.48446888482.1';
const fixture = await realpath(new URL('./mcp/plugin/', import.meta.url));
assert.ok(!fixture.startsWith(`${support}/`), 'The spike fixture must stay outside the app');
const run = promisify(execFile);

function childPids(parent, name) {
  const args = ['-P', String(parent), ...(name ? ['-x', name] : [])];
  try {
    return execFileSync('/usr/bin/pgrep', args, { encoding: 'utf8' }).trim().split('\n').map(Number);
  } catch (error) {
    if (error.status === 1) { return []; }
    throw error;
  }
}

function hasStopped(pid) {
  try { process.kill(pid, 0); return false; } catch (error) {
    if (error.code === 'ESRCH') { return true; }
    throw error;
  }
}

const status = async (page) => page.evaluate(async () => (await window.skaz.getBackendStatus()).phase);
async function waitFor(check, explanation, timeout = 40_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) { return result; }
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${explanation}`);
}

async function verifyOpenCodeSetup(page) {
  const openCode = page.locator('.kb-agentcards > [data-engine="opencode"]');
  await openCode.getByRole('button', { name: 'Set up account' }).click();
  const setup = page.getByRole('dialog', { name: 'Set up OpenCode' });
  await setup.locator('pre').waitFor();
  await setup.getByRole('button', { name: 'Cancel', exact: true }).click();
  await setup.waitFor({ state: 'hidden' });
}

const markerPath = join(profile, 'bb/bb-app-runtime.json');
async function runtimeMarker() {
  try { return JSON.parse(await readFile(markerPath, 'utf8')); } catch (error) {
    if (error instanceof SyntaxError || error.code === 'ENOENT') { return null; }
    throw error;
  }
}

async function firstProtectedResponse(signal) {
  const deadline = Date.now() + 50_000;
  while (!signal.aborted && Date.now() < deadline) {
    const marker = await runtimeMarker();
    if (marker) {
      assert.match(marker.serverUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
      const endpoint = new URL('/api/v1/hosts', marker.serverUrl);
      const response = await fetch(endpoint, {
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(250)]),
      }).catch(() => null);
      if (response) {
        await response.body?.cancel();
        return response.status;
      }
    }
    await delay(20);
  }
  throw new Error('No protected BB endpoint response during startup');
}

const stockClient = `
  import assert from 'node:assert/strict';
  import { readFileSync, realpathSync } from 'node:fs';
  import { createRequire } from 'node:module';
  import { pathToFileURL } from 'node:url';
  import { dirname, join, sep } from 'node:path';
  const [packageDir, baseUrl, fixture, launch] = process.argv.slice(1);
  const depRoot = dirname(packageDir);
  const require = createRequire(join(packageDir, 'dist/bb-app.js'));
  const toolchain = { esbuild: '0.28.2', tailwindcss: '4.3.0', '@tailwindcss/node': '4.3.0', '@tailwindcss/oxide': '4.3.0' };
  for (const [name, version] of Object.entries(toolchain)) {
    assert.ok(realpathSync(require.resolve(name)).startsWith(depRoot + sep));
    assert.equal(JSON.parse(readFileSync(join(depRoot, name, 'package.json'), 'utf8')).version, version);
  }
  const { BBSdk } = await import(pathToFileURL(join(packageDir, 'dist/index.js')).href);
  const bb = new BBSdk({ baseUrl, timeoutMs: 5_000 });
  const { via, requireSignIn } = await bb.experimental_access.session();
  assert.equal(via, 'local');
  assert.equal(requireSignIn, true);
  const hosts = await bb.hosts.list();
  assert.equal(hosts.length, 1);
  if (hosts[0].status !== 'connected') process.exit(42);
  const fixtureManifest = JSON.parse(readFileSync(join(fixture, 'package.json'), 'utf8'));
  assert.equal(fixtureManifest.name, 'bb-plugin-skaz-mcp-spike');
  const id = 'skaz-mcp-spike';
  const source = 'path:' + fixture;
  const { plugins } = await bb.plugins.list();
  const previous = plugins.find((record) => record.id === id);
  let plugin;
  if (launch === 'cold') {
    assert.equal(previous, undefined);
    plugin = await bb.plugins.install({ source });
  } else {
    if (!previous || (previous.status === 'error' && previous.statusDetail === 'not loaded')) { process.exit(42); }
    plugin = previous;
  }
  assert.equal(plugin.id, id);
  assert.equal(plugin.status, 'running');
  assert.equal(plugin.version, fixtureManifest.version);
  assert.equal(plugin.source, source);
  const fixturePlugin = { id, version: plugin.version, status: plugin.status, sourceMatchesFixture: true,
    mode: launch === 'cold' ? 'installed' : 'restored' };
  console.log(JSON.stringify({ via, requireSignIn, connected: true, fixturePlugin, toolchain }));
`;

async function launch(label) {
  assert.equal(await runtimeMarker(), null, 'Stale BB marker before app launch');
  const abort = new AbortController();
  const firstResponse = (async () => {
    try { return { http: await firstProtectedResponse(abort.signal) }; }
    catch (error) { return { error }; }
  })();
  let app;
  let stopPids = [];
  try {
    app = await electron.launch({ executablePath: executable, env,
      args: [`--user-data-dir=${profile}`, `--proxy-server=${proxy}`], timeout: 45_000 });
    const mainPid = app.process().pid;
    stopPids = [mainPid];
    const appInfo = await app.evaluate(({ app: current }) => ({
      packaged: current.isPackaged, version: current.getVersion(), data: current.getPath('userData'),
      documents: current.getPath('documents'), electron: process.versions.electron,
    }));
    assert.deepEqual(appInfo, { packaged: true, version: '0.4.2', data: profile,
      documents: join(profile, 'Documents'), electron: '44.9.3' });
    const page = await app.firstWindow({ timeout: 30_000 });
    await page.locator('#root > *').first().waitFor({ state: 'visible' });
    assert.match(page.url(), /^file:.*\/app\.asar\/dist\/renderer\/index\.html/);
    await waitFor(async () => (await status(page)) === 'ready', 'frozen Python health');
    const library = await page.evaluate(() => window.skaz.request({ method: 'GET', path: '/kb/library' }));
    assert.equal(library.ok, true);
    const marker = await waitFor(runtimeMarker, 'private BB runtime marker');
    assert.equal(await realpath(marker.entryPath), join(packageDir, 'dist/bb-app.js'));
    assert.equal(marker.version, runtimeVersion);
    assert.ok(childPids(mainPid).includes(marker.pid), 'Launcher is not owned by SKAZ');
    assert.match(marker.serverUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    const base = new URL(marker.serverUrl);
    assert.notEqual(base.port, '38886');
    const initial = await firstResponse;
    if (initial.error) { throw initial.error; }
    assert.equal(initial.http, 401, 'The first reachable ordinary BB request must require sign-in');
    await waitFor(async () => {
      try { return (await fetch(new URL('/health', base), { signal: AbortSignal.timeout(1000) })).ok; }
      catch { return false; }
    }, 'BB health');
    const denied = await fetch(new URL('/api/v1/hosts', base), { redirect: 'error', signal: AbortSignal.timeout(5000) });
    assert.equal(denied.status, 401);
    await denied.body?.cancel();
    let providerSetup = null;
    const privateOpenCode = join(profile, 'bb-provider-tools/bin/opencode');
    if (label === 'cold') {
      await page.getByRole('button', { name: 'Next', exact: true }).click();
      await page.getByRole('heading', { name: 'Choose an agent' }).waitFor();
      assert.deepEqual(await page.locator('.kb-agentcards > [data-engine]').evaluateAll(
        (nodes) => nodes.map((node) => node.getAttribute('data-engine'))), ['codex', 'hermes', 'opencode']);
      const openCode = page.locator('.kb-agentcards > [data-engine="opencode"]');
      providerSetup = 'three-card onboarding';
      if (installOpenCode) {
        await assert.rejects(lstat(privateOpenCode), { code: 'ENOENT' });
        await openCode.getByRole('button', { name: 'Install', exact: true }).click();
        const setupNow = openCode.getByRole('button', { name: 'Set up account' });
        const restartNeeded = openCode.getByText('Restart to check', { exact: true });
        await setupNow.or(restartNeeded).first().waitFor({ timeout: 195_000 });
        const binary = await lstat(privateOpenCode);
        assert.equal(binary.isFile(), true);
        assert.equal(binary.mode & 0o777, 0o700);
        providerSetup = 'OpenCode installed in the disposable SKAZ profile';
      }
      if (installCodex) {
        const privateCodex = join(profile, 'bb-provider-tools/bin/codex');
        await assert.rejects(lstat(privateCodex), { code: 'ENOENT' });
        const codex = page.locator('.kb-agentcards > [data-engine="codex"]');
        await codex.getByRole('button', { name: 'Install', exact: true }).click();
        const setupNow = codex.getByRole('button', { name: 'Sign in', exact: true });
        const restartNeeded = codex.getByText('Restart to check', { exact: true });
        await setupNow.or(restartNeeded).first().waitFor({ timeout: 195_000 });
        assert.ok((await realpath(privateCodex)).startsWith(join(profile, 'bb-provider-tools') + '/'));
        await run('/usr/bin/codesign', ['--verify', '--strict', privateCodex]);
        providerSetup = 'Codex installed in the disposable SKAZ profile';
      }
      if (openCodeExecutable) {
        await verifyOpenCodeSetup(page);
        providerSetup = 'OpenCode native setup opened and cancelled';
      }
    } else if (installOpenCode) {
      const detected = await waitFor(async () => {
        const result = await page.evaluate(() => window.skaz.bbProvider({ action: 'statuses', providerId: 'acp-opencode' }));
        return result.providers?.[0]?.health === 'detected' && result.providers[0].version === '2.4.5';
      }, 'private OpenCode retained on restart');
      assert.equal(detected, true);
      await page.getByRole('button', { name: 'Next', exact: true }).click();
      await page.getByRole('heading', { name: 'Choose an agent' }).waitFor();
      await verifyOpenCodeSetup(page);
      providerSetup = 'OpenCode private 2.4.5 detected after restart, native setup opened and cancelled';
    }
    if (label === 'restart' && installCodex) {
      const detected = await waitFor(async () => {
        const reply = await page.evaluate(() => window.skaz.bbProvider({ action: 'statuses', providerId: 'codex' }));
        return reply.providers?.[0]?.health === 'unauthenticated' && reply.providers[0].version === '0.175.0'
          && reply.providers[0].canSignIn;
      }, 'private unsigned-in Codex retained on restart');
      assert.equal(detected, true);
      await page.getByRole('button', { name: 'Next', exact: true }).click();
      await page.getByRole('heading', { name: 'Choose an agent' }).waitFor();
      const codex = page.locator('.kb-agentcards > [data-engine="codex"]');
      const signIn = codex.getByRole('button', { name: 'Sign in', exact: true });
      await signIn.waitFor();
      assert.equal(await signIn.isEnabled(), false);
      await codex.getByRole('checkbox').check();
      assert.equal(await signIn.isEnabled(), true);
      const refused = await page.evaluate(() => window.skaz.bbProvider({ action: 'startSignIn', providerId: 'codex', consent: false }));
      assert.equal(refused.ok, false);
      assert.match(refused.error, /confirm how codex uses/iu);
      providerSetup = 'Codex private 0.175.0 detected after restart, native sign-in requires consent';
    }
    const bootstrap = await assertPackagedBootstrap(page, profile, label);
    const sdk = await waitFor(async () => {
      try {
        const { stdout } = await run(executable,
          ['--input-type=module', '-e', stockClient, packageDir, base.origin, fixture, label], {
          env: { ...env, ELECTRON_RUN_AS_NODE: '1', BB_DATA_DIR: join(profile, 'bb') },
          encoding: 'utf8', timeout: 25_000,
        });
        return JSON.parse(stdout);
      } catch (error) {
        if (error.code === 42) { return null; }
        throw new Error(`Packaged SDK access probe exited ${error.code}`, { cause: error });
      }
    }, 'connected host and path plugin via stock BBSdk');
    const sidecar = childPids(marker.pid);
    assert.equal(sidecar.length, 2);
    const [backend] = childPids(mainPid, 'skaz-backend');
    assert.ok(backend, 'Did not find genuine packaged Python backend process');
    stopPids = [mainPid, marker.pid, backend, ...sidecar];
    await page.screenshot({ path: join(output, `renderer-${label}.png`), animations: 'disabled' });
    return { launch: label, app: appInfo.version, electron: appInfo.electron, packagedRenderer: true,
      pythonHealth: 'ready', libraryState: library.data.state, bb: marker.version,
      firstAnonymousHttp: initial.http, anonymousHttp: denied.status,
      sdkVia: sdk.via, requireSignIn: sdk.requireSignIn, localHost: sdk.connected, managedBbChildren: sidecar.length,
      pid: marker.pid, bootstrap, providerSetup, fixturePlugin: sdk.fixturePlugin, toolchain: sdk.toolchain, shutdown: 'verified' };
  } finally {
    abort.abort();
    await app?.close();
    await waitFor(() => stopPids.every(hasStopped), 'all managed processes exit', 12_000);
  }
}

let verified = false;
try {
  const first = await launch('cold');
  const second = await launch('restart');
  assert.notEqual(first.pid, second.pid);
  assert.deepEqual(first.bootstrap, second.bootstrap, 'The project, library and plugin must survive restart');
  assert.equal(first.fixturePlugin.id, second.fixturePlugin.id);
  const receipt = [first, second];
  await writeFile(join(output, 'app-lifecycle.json'), `${JSON.stringify(receipt, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
  verified = true;
} finally {
  rejectProxy.close();
  if (verified) { await rm(profileRoot, { recursive: true, force: true }); }
  else { process.stderr.write(`Failure diagnostics are in the disposable profile ${profileRoot}\n`); }
}
