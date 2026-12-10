import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const load = createRequire(path.join(process.argv[2], 'package.json'));

async function main() {
  const Database = load('better-sqlite3');
  const database = new Database(':memory:');
  try {
    assert.equal(database.prepare('SELECT 42 AS result').get().result, 42);
  } finally {
    database.close();
  }

  const terminal = load('node-pty').spawn('/usr/bin/printf', ['pty-ready'], {
    cwd: process.cwd(), env: process.env, cols: 80, rows: 24,
  });
  let output = '';
  terminal.onData((chunk) => { output += chunk; });
  const exitCode = await new Promise((resolve) => {
    terminal.onExit((event) => resolve(event.exitCode));
  });
  assert.equal(exitCode, 0);
  assert.match(output, /pty-ready/);

  const watchDir = path.resolve('watch-dir');
  const snapshot = path.resolve('watch.snapshot');
  fs.mkdirSync(watchDir);
  await load('@parcel/watcher').writeSnapshot(watchDir, snapshot);
  assert.ok(fs.statSync(snapshot).size > 0);

  const fd = fs.openSync('lock-probe', 'w');
  try {
    assert.equal(load('fs-native-extensions').tryLock(fd), true);
  } finally {
    fs.closeSync(fd);
  }

  const nativeBindings = Object.keys(load.cache).filter((file) => file.endsWith('.node'));
  assert.equal(nativeBindings.length, 4);
  for (const binding of nativeBindings) {
    const runtime = path.resolve(process.argv[2], '..');
    const relative = path.relative(runtime, binding);
    assert.ok(!relative.startsWith('..'), `binding resolved outside packaged runtime: ${binding}`);
    process.stdout.write(`Native binding exercised: ${relative}\n`);
  }
}

await main();
