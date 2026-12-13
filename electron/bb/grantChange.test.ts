// @vitest-environment node

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { keepSkazMcpInstructions, skazMcpGrantChange, writeSkazMcpGrant } from './grants';
import type { SkazMcpGrant } from './grants';

const ROOTS: Array<string> = [];

afterEach(() => {
  for (const root of ROOTS.splice(0)) { rmSync(root, { recursive: true, force: true }); }
});

function dataDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'skaz-grant-change-'));
  ROOTS.push(root);
  const directory = join(root, 'bb');
  mkdirSync(directory, { mode: 0o700 });
  return directory;
}

const record = (overrides: Partial<SkazMcpGrant> = {}): SkazMcpGrant => ({
  threadId: 'thr_change', projectId: 'project', hostId: 'host', providerId: 'codex', port: 18_100,
  expiresAtMs: Date.now() + 100_000, grant: 'a'.repeat(43), dispatchKey: 'b'.repeat(43),
  instructions: '<role>old rules</role>', ...overrides,
});

it('tells an access change from a change of session rules alone', () => {
  const dir = dataDir();
  expect(skazMcpGrantChange(dir, record())).toBe('access');
  writeSkazMcpGrant(dir, record());
  expect(skazMcpGrantChange(dir, record({ expiresAtMs: Date.now() + 200_000, dispatchKey: 'c'.repeat(43) }))).toBe('none');
  expect(skazMcpGrantChange(dir, record({ instructions: '<role>new rules</role>' }))).toBe('instructions');
  expect(skazMcpGrantChange(dir, record({ instructions: '<role>new rules</role>', port: 18_101 }))).toBe('access');
  expect(skazMcpGrantChange(dir, record({ grant: 'd'.repeat(43) }))).toBe('access');
});

it('keeps the running session’s rules so the new ones are still applied at the next start', () => {
  const dir = dataDir();
  writeSkazMcpGrant(dir, record());
  const next = record({ instructions: '<role>new rules</role>', dispatchKey: 'c'.repeat(43) });
  const kept = keepSkazMcpInstructions(dir, next);
  expect(kept).toEqual({ ...next, instructions: '<role>old rules</role>' });
  writeSkazMcpGrant(dir, kept);
  expect(skazMcpGrantChange(dir, next)).toBe('instructions');
  writeSkazMcpGrant(dir, next);
  expect(skazMcpGrantChange(dir, next)).toBe('none');
});

it('drops new rules for a session that started without any', () => {
  const dir = dataDir();
  const { instructions: _none, ...withoutRules } = record();
  writeSkazMcpGrant(dir, withoutRules);
  const kept = keepSkazMcpInstructions(dir, record({ instructions: '<role>new rules</role>' }));
  expect('instructions' in kept).toBe(false);
});
