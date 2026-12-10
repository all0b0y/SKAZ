// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { workspaceFor } from './bootstrap';

const cleanup: Array<string> = [];
afterEach(async () => {
  for (const root of cleanup.splice(0)) { await rm(root, { recursive: true, force: true }); }
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'skaz-bb-workspace-test-'));
  cleanup.push(root);
  const documents = path.join(root, 'Documents');
  const data = path.join(root, 'private');
  const library = path.join(root, 'Library');
  for (const dir of [documents, data, library]) { await mkdir(dir, { mode: 0o700 }); }
  return { documents, data, library };
}

describe('bb library workspace', () => {
  it('reserves the main Documents workspace for the first durable library identity and reuses it', async () => {
    const { documents, data, library } = await fixture();
    const old = { id: 'lib-original', root: library };
    const first = await workspaceFor(old, documents, data);
    expect(path.basename(first)).toBe('Agent Workspace');
    expect(await readFile(path.join(data, 'skaz-primary-library'), 'utf8')).toBe('lib-original\n');
    const next = await workspaceFor({ id: 'lib-recreated', root: library }, documents, data);
    expect(path.dirname(next)).toBe(path.dirname(first));
    expect(next).not.toBe(first);
    expect(await workspaceFor(old, documents, data)).toBe(first);
  });

  it('rejects a workspace that aliases a library or is already a symlink', async () => {
    const { documents, data, library } = await fixture();
    await expect(workspaceFor({ id: 'lib-original', root: documents }, documents, data)).rejects.toThrow(/overlaps/);
    await symlink(library, path.join(documents, 'Agent Workspace'), 'dir');
    await expect(workspaceFor({ id: 'lib-original', root: library }, documents, data)).rejects.toThrow(/canonical/);
  });
});
