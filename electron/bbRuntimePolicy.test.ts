// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { prepareBbPolicy } from './bbRuntimePolicy';

const cleanup: Array<string> = [];
afterEach(() => {
  for (const directory of cleanup.splice(0)) { rmSync(directory, { recursive: true, force: true }); }
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'skaz-bb-policy-test-'));
  cleanup.push(root);
  const userData = path.join(root, 'userData');
  const dataDir = path.join(userData, 'bb');
  mkdirSync(userData, { mode: 0o700 });
  const seed = path.join(root, 'bb-policy.db');
  const database = new DatabaseSync(seed);
  database.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, display_name TEXT NOT NULL);
    CREATE TABLE app_settings_values (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE system_experiments (key TEXT PRIMARY KEY, value INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO app_settings_values VALUES ('requireSignIn', 'true', 0);
    INSERT INTO system_experiments VALUES ('serverRoutes', 1, 0);
  `);
  database.close();
  return { dataDir, seed, database: path.join(dataDir, 'bb.db') };
}

function readPolicy(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return [db.prepare("SELECT value FROM app_settings_values WHERE key = 'requireSignIn'").get()?.value,
      db.prepare("SELECT value FROM system_experiments WHERE key = 'serverRoutes'").get()?.value];
  } finally { db.close(); }
}

describe('bb access policy before listening', () => {
  it('copies a seed and enforces sign-in on fresh and existing profiles', () => {
    const { dataDir, seed, database } = fixture();
    prepareBbPolicy(dataDir, seed);
    expect(readPolicy(database)).toEqual(['true', 1]);
    const db = new DatabaseSync(database);
    db.exec("UPDATE app_settings_values SET value = 'false'; UPDATE system_experiments SET value = 0;");
    db.exec("INSERT INTO app_settings_values VALUES ('user-setting', 'unchanged', 2)");
    db.close();
    prepareBbPolicy(dataDir, seed);
    expect(readPolicy(database)).toEqual(['true', 1]);
    const reopened = new DatabaseSync(database, { readOnly: true });
    expect(reopened.prepare("SELECT value FROM app_settings_values WHERE key = 'user-setting'").get()?.value).toBe('unchanged');
    reopened.close();
  });

  it('refuses an active launcher before changing settings', () => {
    const { dataDir, seed, database } = fixture();
    mkdirSync(dataDir, { mode: 0o700 });
    writeFileSync(path.join(dataDir, 'bb-app-runtime.json'), JSON.stringify({ pid: process.pid }));
    expect(() => prepareBbPolicy(dataDir, seed)).toThrow(/already running/);
    expect(existsSync(database)).toBe(false);
  });

  it('refuses incompatible SQLite schemas and leaves policy rows unchanged', () => {
    const { dataDir, seed, database } = fixture();
    mkdirSync(dataDir, { mode: 0o700 });
    const db = new DatabaseSync(database);
    db.exec('CREATE TABLE app_settings_values (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)');
    db.exec("INSERT INTO app_settings_values VALUES ('requireSignIn', 'false', 0)");
    db.close();
    chmodSync(database, 0o600);
    expect(() => prepareBbPolicy(dataDir, seed)).toThrow();
    const reopened = new DatabaseSync(database, { readOnly: true });
    expect(reopened.prepare("SELECT value FROM app_settings_values WHERE key = 'requireSignIn'").get()?.value).toBe('false');
    reopened.close();
  });

  it('refuses profile database symlinks and pending server imports', () => {
    const { dataDir, seed, database } = fixture();
    mkdirSync(dataDir, { mode: 0o700 });
    symlinkSync(seed, database);
    expect(() => prepareBbPolicy(dataDir, seed)).toThrow(/unsafe/);
    rmSync(database);
    writeFileSync(path.join(dataDir, 'server-import.json'), '{}');
    expect(() => prepareBbPolicy(dataDir, seed)).toThrow(/server move/);
    expect(existsSync(database)).toBe(false);
  });
});
