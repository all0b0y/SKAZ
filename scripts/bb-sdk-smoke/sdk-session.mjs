// Run via runtime-probe.py --check-sdk-session on its disposable profile.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const profile = await realpath(process.env.BB_DATA_DIR);
const sandbox = await realpath(process.cwd());
assert.equal(dirname(profile), sandbox, 'SDK probe needs a disposable sibling of home');
assert.equal(await realpath(process.env.HOME), join(sandbox, 'home'));
assert.notEqual(profile, await realpath(process.env.HOME));
const packageRoot = await realpath(process.argv[2]);
const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
const runtime = JSON.parse(await readFile(join(profile, 'bb-app-runtime.json'), 'utf8'));
assert.equal(manifest.name, 'bb-app');
assert.equal(manifest.version, runtime.version);
assert.equal(await realpath(runtime.entryPath), join(packageRoot, 'dist', 'bb-app.js'));
assert.ok(Number.isSafeInteger(runtime.pid) && runtime.pid > 1);
process.kill(runtime.pid, 0);
const address = new URL(process.env.BB_SERVER_URL);
assert.equal(address.href, new URL(runtime.serverUrl).href);
assert.equal(address.origin + '/', address.href);
assert.equal(address.protocol, 'http:');
assert.equal(address.hostname, '127.0.0.1');
assert.ok(address.port && address.port !== '38886', 'SDK probe needs a private listener');

const sdkEntry = createRequire(join(packageRoot, 'package.json')).resolve('bb-app');
const { BBSdk } = await import(pathToFileURL(sdkEntry).href);
const sdk = new BBSdk({ baseUrl: address.origin, timeoutMs: 10_000 });
assert.ok(sdk.experimental_access, 'The runtime lacks private SDK sign-in');
const before = await sdk.experimental_access.session();
assert.equal(before.via, 'local', 'SDK should authenticate with the private local token');
// In this upstream version the experiment and its separate access policy are both required.
await sdk.system.updateExperiments({ serverRoutes: true });
await sdk.experimental_access.setRequireSignIn({ enabled: true });
const after = await sdk.experimental_access.session();
assert.equal(after.via, 'local');
assert.equal(after.requireSignIn, true);
const anonymous = await fetch(new URL('/api/v1/hosts', address), {
  redirect: 'error', signal: AbortSignal.timeout(10_000),
});
assert.equal(anonymous.status, 401, 'Private server should require an authenticated SDK');
await anonymous.body?.cancel();
const host = (await sdk.hosts.list()).find(entry => entry.status === 'connected');
assert.ok(host, 'Expected the private host daemon');
const workspace = await mkdtemp(join(sandbox, 'sdk-events-'));
const project = await sdk.projects.create({
  name: 'SDK event probe', source: { type: 'local_path', hostId: host.id, path: workspace },
});

// An entity subscription opens the socket. Observe a mutation on the project we just created.
const opened = Promise.withResolvers();
const changed = Promise.withResolvers();
const observe = sdk.subscribe({ event: 'realtime:connection', callback(event) {
  if (event.state === 'connected') {
    opened.resolve();
  }
} });
let unsubscribe;
let timer;
let updateAttempts = 0;
try {
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('SDK realtime event timed out')), 10_000);
  });
  unsubscribe = sdk.subscribe({ event: 'project:changed', projectId: project.id, callback(event) {
    if (event.id === project.id && event.changes.includes('project-updated')) {
      changed.resolve(true);
    }
  } });
  await Promise.race([opened.promise, deadline]);
  // bb acknowledges the socket before the server has necessarily subscribed.
  // Updating the same disposable project is repeatable; report how many writes preceded delivery.
  const observed = changed.promise;
  let delivered = false;
  while (!delivered && updateAttempts < 10) {
    updateAttempts += 1;
    const name = `Observed SDK event ${updateAttempts}`;
    const updated = await sdk.projects.update({ projectId: project.id, name });
    assert.equal(updated.name, name);
    delivered = await Promise.race([observed, delay(300, false), deadline]);
  }
  assert.ok(delivered, 'SDK handshake succeeded but no project update arrived');
} finally {
  clearTimeout(timer);
  unsubscribe?.();
  observe();
  await sdk.projects.delete({ projectId: project.id });
}
process.stdout.write(JSON.stringify({ version: manifest.version, initialRequireSignIn: before.requireSignIn,
  requireSignIn: after.requireSignIn, authorizedVia: after.via, anonymousHttp: anonymous.status,
  sdkHttp: 'connected host', sdkRealtime: 'updated project event', updateAttempts }) + "\n");
