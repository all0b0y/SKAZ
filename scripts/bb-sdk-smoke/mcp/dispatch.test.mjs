import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import plugin from '../../../integrations/bb-plugin-skaz/server.mjs';

test('BB dispatch selects the actual receipt; the extra credential never reaches the model', async (t) => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'skaz-dispatch-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const folder = join(dataDir, 'skaz-mcp-grants');
  fs.mkdirSync(folder, { mode: 0o700 });
  const name = createHash('sha256').update('thread').digest('hex');
  const file = join(folder, `${name}.json`);
  const grant = 'g'.repeat(43), dispatchKey = 'd'.repeat(43);
  const record = { threadId: 'thread', projectId: 'project', hostId: 'host', providerId: 'codex',
    port: 8765, expiresAtMs: Date.now() + 60_000, grant, dispatchKey };
  fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
  if (process.platform === 'win32') {
    // Exercise the POSIX-only plugin's dispatch logic on Windows with a private-owner fixture.
    const stat = fs.lstatSync, fstat = fs.fstatSync;
    process.getuid = () => 1;
    t.mock.method(fs, 'lstatSync', (path) => path === folder
      ? Object.assign(stat(path), { mode: fs.constants.S_IFDIR | 0o700, uid: 1 }) : stat(path));
    t.mock.method(fs, 'fstatSync', (fd) => Object.assign(fstat(fd), { mode: fs.constants.S_IFREG | 0o600, uid: 1 }));
    syncBuiltinESMExports();
    t.after(() => { delete process.getuid; t.mock.restoreAll(); syncBuiltinESMExports(); });
  }
  let dispatch, servers;
  plugin({
    server: { experimental_dataDir: dataDir },
    experimental_hooks: { on(name, callback) { assert.equal(name, 'message.dispatch'); dispatch = callback; } },
    agents: { configure() {}, experimental_contributeMcpServers(callback) { servers = callback; } },
  });
  const context = { thread: { id: 'thread' }, project: { id: 'project' }, host: { id: 'host' },
    requestedExecution: { providerId: 'codex' } };
  const request = randomUUID();
  const text = 'SKAZ transport receipt ' + request;
  const call = (visibility) => dispatch({ ...context, input: { blocks: [{ type: 'text', visibility, text }] } });
  const http = t.mock.method(globalThis, 'fetch', async () => ({ status: 204 }));
  assert.equal((await call('visible')).action, 'proceed');
  assert.equal(http.mock.callCount(), 0);
  assert.equal((await call('agent-only')).action, 'proceed');
  const [url, options] = http.mock.calls[0].arguments;
  assert.equal(url, `http://127.0.0.1:8765/kb/mcp/bb/thread/dispatch/${request}`);
  assert.equal(options.headers['X-SKAZ-Dispatch-Key'], dispatchKey);
  assert.equal(options.headers.Authorization, `Bearer ${grant}`);
  assert.equal(options.redirect, 'error');
  const exposed = servers({ ...context, provider: { id: 'codex' } });
  assert.deepEqual(exposed[0].headers, { Authorization: `Bearer ${grant}` });
  assert.ok(!JSON.stringify(exposed).includes(dispatchKey));
  http.mock.mockImplementation(async () => ({ status: 401 }));
  assert.equal((await call('agent-only')).action, 'wait');
});
