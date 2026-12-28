import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function privatePort() {
  const listener = createServer();
  try {
    await new Promise((ready, reject) => {
      listener.once('error', reject);
      listener.listen(0, '127.0.0.1', ready);
    });
    return listener.address().port;
  } finally { await new Promise((finished) => { listener.close(finished); }); }
}

export async function configureOpenCodeService(binary, env) {
  const home = env.HOME;
  assert.match(home, /^\/private\/tmp\/skaz-bb-product-[A-Za-z0-9]+\/home$/u);
  const port = await privatePort();
  const options = { cwd: home, env, timeout: 20_000 };
  async function service(action, ...args) {
    try { await run(binary, ['service', action, ...args], options); }
    catch { throw new Error(`OpenCode service ${action} failed in the disposable profile`); }
  }
  await service('set', 'port', String(port));
  async function owner() {
    let record;
    try { record = JSON.parse(await readFile(join(home, '.local/state/opencode/service.json'), 'utf8')); }
    catch (error) {
      if (error?.code === 'ENOENT') { return null; }
      throw error;
    }
    assert.ok(Number.isInteger(record.pid) && record.pid > 1);
    const address = new URL(record.url);
    assert.equal(address.hostname, '127.0.0.1');
    assert.equal(Number(address.port), port);
    let files;
    try { files = await run('/usr/sbin/lsof', ['-nP', '-a', '-p', String(record.pid), '-d', 'cwd', '-Fn'], options); }
    catch (error) {
      if (error?.code === 1) { return null; }
      throw error;
    }
    assert.ok(files.stdout.split('\n').includes(`n${home}`), 'OpenCode service belongs to another home');
    return record.pid;
  }
  return {
    port,
    async warm() {
      await service('start');
      assert.ok(await owner(), 'The disposable OpenCode service did not become ready');
    },
    async stop() {
      if (!await owner()) { return; }
      await service('stop');
      assert.equal(await owner(), null, 'The disposable OpenCode service remained running');
    },
  };
}
