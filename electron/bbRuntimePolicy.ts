import { constants, closeSync, copyFileSync, chmodSync, fstatSync, linkSync, lstatSync,
  mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const BB_VERSION = '0.51.1-nightly.48446888482.1';
export const BB_PACKAGE_SUBDIR = 'node_modules/bb-app';

export function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function rejectUnsafeFile(stat: ReturnType<typeof fstatSync>): void {
  if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== 'win32' && stat.uid !== process.getuid?.())) {
    throw new Error('The private bb profile contains an unsafe file');
  }
}

export function privateBbText(file: string): string | undefined {
  let fd: number;
  if (process.platform === 'win32') {
    try {
      if (lstatSync(file).isSymbolicLink()) {
        throw Object.assign(new Error('Symlink refused in private bb profile'), { code: 'ELOOP' });
      }
      fd = openSync(file, constants.O_RDONLY);
    } catch (error) {
      if (hasErrorCode(error, 'ENOENT')) { return undefined; }
      throw error;
    }
  } else {
    try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW); } catch (error) {
      if (hasErrorCode(error, 'ENOENT')) { return undefined; }
      throw error;
    }
  }
  try {
    rejectUnsafeFile(fstatSync(fd));
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

function bbRecord(file: string): object | undefined {
  const contents = privateBbText(file);
  if (contents === undefined) { return undefined; }
  const record: unknown = JSON.parse(contents);
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error('The private bb profile contains a malformed record');
  }
  return record;
}

export function bbRuntimeMarker(dataDir: string) {
  const marker = bbRecord(path.join(dataDir, 'bb-app-runtime.json'));
  if (!marker) { return undefined; }
  if (!('pid' in marker) || typeof marker.pid !== 'number' || !Number.isSafeInteger(marker.pid) || marker.pid <= 0) {
    throw new Error('The private bb profile has an invalid launcher record');
  }
  return {
    pid: marker.pid,
    serverUrl: 'serverUrl' in marker ? marker.serverUrl : undefined,
    entryPath: 'entryPath' in marker ? marker.entryPath : undefined,
    version: 'version' in marker ? marker.version : undefined,
  };
}

export function bbProcessExists(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    if (hasErrorCode(error, 'ESRCH')) { return false; }
    throw error;
  }
}

export function isBbReservedEnv(key: string): boolean {
  return /^(BB_|ELECTRON_|DYLD_|LD_|NODE_OPTIONS$|NODE_PATH$|CODEX_HOME$|PATH$)/u.test(key);
}

function checkProfile(dataDir: string): void {
  try { mkdirSync(dataDir, { mode: 0o700 }); } catch (error) {
    if (!hasErrorCode(error, 'EEXIST')) { throw error; }
  }
  const stat = lstatSync(dataDir);
  if (stat.isSymbolicLink() || !stat.isDirectory() || (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))) {
    throw new Error('The private bb profile must be a user-owned directory with mode 0700');
  }
  const marker = bbRuntimeMarker(dataDir);
  if (marker && bbProcessExists(marker.pid)) { throw new Error('A launcher is already running for the private bb profile'); }
  for (const name of ['server-moved.json', 'server-import.json']) {
    if (privateBbText(path.join(dataDir, name)) !== undefined) {
      throw new Error('The private bb profile contains an unfinished server move');
    }
  }
  const config = bbRecord(path.join(dataDir, 'config.json'));
  const configVars = config && 'config' in config ? config.config : undefined;
  if ((config && ['serverUrl', 'machineCredential', 'connectMachineId'].some((key) => Object.hasOwn(config, key)))
      || (configVars && typeof configVars === 'object' && 'BB_APP_URL' in configVars && configVars.BB_APP_URL)) {
    throw new Error('The private bb profile contains a remote server configuration');
  }
  const envFile = bbRecord(path.join(dataDir, 'env.json'));
  const env = envFile && 'env' in envFile ? envFile.env : undefined;
  if (env && typeof env === 'object' && Object.keys(env).some(isBbReservedEnv)) {
    throw new Error('The private bb profile overrides reserved runtime variables');
  }
  for (const name of ['bb.db-wal', 'bb.db-shm', 'local-access-token']) {
    try { rejectUnsafeFile(lstatSync(path.join(dataDir, name))); } catch (error) {
      if (!hasErrorCode(error, 'ENOENT')) { throw error; }
    }
  }
}

function setPolicy(database: string, fresh: boolean): void {
  const db = new DatabaseSync(database, { timeout: 1000 });
  try {
    db.exec('BEGIN IMMEDIATE');
    // Pinned bb migration 0179 normally creates the local owner. The published
    // seed has no instance identities, so restore this per-installation row.
    if (fresh) {
      db.exec("INSERT INTO users (id, display_name) SELECT 'usr_' || lower(hex(randomblob(16))), 'Owner' WHERE NOT EXISTS (SELECT 1 FROM users)");
    }
    if (!db.prepare('SELECT id FROM users LIMIT 1').get()) { throw new Error('The private bb profile has no owner'); }
    const now = Date.now();
    db.prepare(`INSERT INTO app_settings_values (key, value, updated_at) VALUES ('requireSignIn', 'true', ?)
      ON CONFLICT (key) DO UPDATE SET value = 'true', updated_at = excluded.updated_at`).run(now);
    db.prepare(`INSERT INTO system_experiments (key, value, updated_at) VALUES ('serverRoutes', 1, ?)
      ON CONFLICT (key) DO UPDATE SET value = 1, updated_at = excluded.updated_at`).run(now);
    if (db.prepare("SELECT value FROM app_settings_values WHERE key = 'requireSignIn'").get()?.value !== 'true'
        || db.prepare("SELECT value FROM system_experiments WHERE key = 'serverRoutes'").get()?.value !== 1) {
      throw new Error('Could not enable required sign-in before starting bb');
    }
    db.exec('COMMIT');
  } finally { db.close(); }
}

/** Prepare and verify the pinned bb access policy before spawning its listener. */
export function prepareBbPolicy(dataDir: string, seed: string): void {
  checkProfile(dataDir);
  const database = path.join(dataDir, 'bb.db');
  try { rejectUnsafeFile(lstatSync(database)); } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) { throw error; }
    const staging = mkdtempSync(path.join(dataDir, '.policy-'));
    try {
      const copy = path.join(staging, 'seed.db');
      copyFileSync(seed, copy, constants.COPYFILE_EXCL);
      chmodSync(copy, 0o600);
      setPolicy(copy, true);
      // Publish the initialized database atomically, without replacing a DB
      // that appeared while copying the seed.
      linkSync(copy, database);
    } finally { rmSync(staging, { recursive: true, force: true }); }
    return;
  }
  setPolicy(database, false);
}
