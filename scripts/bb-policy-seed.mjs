import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const [rootArgument, electronArgument] = process.argv.slice(2);
if (!rootArgument || !electronArgument) { throw new Error('Usage: bb-policy-seed.mjs <runtime directory> <Electron executable>'); }
const root = resolve(rootArgument);
const electron = resolve(electronArgument);
const pkg = join(root, 'node_modules/bb-app');
const pinned = '0.51.1-nightly.48446888482.1';
if (JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).version !== pinned) {
  throw new Error('bb policy seed must be generated with the pinned bb-app package');
}

const scratch = mkdtempSync(join(tmpdir(), 'skaz-bb-seed-'));
const output = mkdtempSync(join(root, '.policy-'));
try {
  const home = join(scratch, 'home');
  const data = join(scratch, 'data');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(data, { mode: 0o700 });
  // The official server runs its migration before creating its listener. Deny all
  // networking for the whole process tree, including during Linux desktop smoke setup.
  const linux = process.platform === 'linux';
  const sandbox = linux ? '/usr/bin/python3' : '/usr/bin/sandbox-exec';
  const policy = linux
    ? ['-I', fileURLToPath(new URL('./bb-seed-linux.py', import.meta.url))]
    : ['-p', '(version 1)(allow default)(deny network*)'];
  const child = spawn(sandbox, [
    ...policy, electron,
    join(pkg, 'dist/bb-server.js'), '--data-dir', data,
    '--server-bind-host', '127.0.0.1', '--server-port', '38886',
  ], {
    detached: true,
    stdio: ['ignore', 'ignore', 'inherit'],
    cwd: scratch,
    env: { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: scratch,
      ELECTRON_RUN_AS_NODE: '1', BB_TELEMETRY: 'false' },
  });
  const timer = setTimeout(() => {
    if (child.pid !== undefined) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
        if (error.code !== 'ESRCH') { throw error; }
      }
    }
  }, 30_000);
  try {
    const exitCode = await new Promise((resolveExit, reject) => {
      child.once('error', reject);
      child.once('exit', resolveExit);
    });
    const stderr = readFileSync(join(data, 'logs/server-stdio.log'), 'utf8');
    if (exitCode !== 1 || !/listen (EPERM|EACCES)\b/.test(stderr)) {
      throw new Error('bb did not finish its no-network schema initialization');
    }
  } finally {
    clearTimeout(timer);
  }

  const database = new DatabaseSync(join(data, 'bb.db'));
  const seed = join(output, 'bb-policy.db');
  try {
    // The upstream boot instantiates these records before starting HTTP. A real
    // profile must get its own identities and marketplace paths on first launch.
    database.exec('DELETE FROM plugin_marketplaces; DELETE FROM projects; DELETE FROM user; DELETE FROM users');
    const structuralData = new Set([
      '__drizzle_migrations', 'sqlite_sequence',
      'thread_search_segments_fts_config', 'thread_search_segments_fts_data',
    ]);
    const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
    for (const { name } of tables) {
      if (typeof name !== 'string' || !/^[a-z_][a-z_0-9]*$/.test(name)) { throw new Error('Unexpected bb seed table name'); }
      if (!structuralData.has(name) && database.prepare(`SELECT 1 FROM "${name}" LIMIT 1`).get()) {
        throw new Error(`Unexpected data in bb policy seed table ${name}`);
      }
    }
    database.exec(`
      INSERT INTO app_settings_values (key, value, updated_at) VALUES ('requireSignIn', 'true', 0);
      INSERT INTO system_experiments (key, value, updated_at) VALUES ('serverRoutes', 1, 0);
    `);
    database.prepare('VACUUM INTO ?').run(seed);
  } finally {
    database.close();
  }
  renameSync(seed, join(root, 'bb-policy.db'));
  process.stdout.write(`Generated data-only bb policy seed alongside ${dirname(pkg)} for ${pinned}\n`);
} finally {
  rmSync(output, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
}
