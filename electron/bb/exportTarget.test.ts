import { mkdir, mkdtemp, realpath, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBbExportTarget } from './exportTarget';

describe('the native folder selection for BB batch export', () => {
  let directory: string;
  beforeEach(async () => { directory = await realpath(await mkdtemp(join(tmpdir(), 'skaz-export-target-'))); });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it('accepts the canonical chosen directory once and revokes it on cancel', async () => {
    const target = createBbExportTarget();
    const alias = join(directory, 'alias');
    const folder = join(directory, 'chosen');
    await mkdir(folder);
    await symlink(folder, alias);
    await target.remember(alias);
    expect(await target.consume(folder)).toBe(true);
    expect(await target.consume(folder)).toBe(false);
    await target.remember(folder);
    await target.remember(null);
    expect(await target.consume(folder)).toBe(false);
  });

  it('rejects a replacement directory and a symlink substituted after selection', async () => {
    const target = createBbExportTarget();
    const folder = join(directory, 'chosen');
    const original = join(directory, 'original');
    await mkdir(folder);
    await target.remember(folder);
    await rename(folder, original);
    await mkdir(folder);
    expect(await target.consume(folder)).toBe(false);
    await target.remember(folder);
    await rename(folder, join(directory, 'replacement'));
    await symlink(original, folder);
    expect(await target.consume(folder)).toBe(false);
  });
});
