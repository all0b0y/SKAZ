import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

async function eventually(read, description) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) { return result; }
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

/** Called after the packaged application's frozen Python backend is ready. */
export async function assertPackagedBootstrap(page, profile, launch) {
  assert.ok(launch === 'cold' || launch === 'restart');
  const library = () => page.evaluate(() => window.skaz.request({ method: 'GET', path: '/kb/library' }));
  if (launch === 'cold') {
    const initial = await library();
    assert.equal(initial.ok, true);
    assert.notEqual(initial.data.state, 'ready');
    assert.deepEqual(await page.evaluate(() => window.skaz.bbStatus()), { phase: 'waiting' });
    await eventually(async () => (await page.evaluate(() => window.skaz.bbProvider({ action: 'statuses' }))).ok,
      'provider setup before library connection');
    // Set up test data through the stock preload bridge. This is a bootstrap
    // assertion, separate from the end-to-end composer click in product.mjs.
    const selected = await page.evaluate(() => window.skaz.request({ method: 'POST', path: '/kb/library', body: { path: null } }));
    assert.equal(selected.ok, true);
    assert.equal(selected.data.state, 'ready');
  }
  const ready = await library();
  assert.equal(ready.ok, true);
  assert.equal(ready.data.state, 'ready');
  await eventually(async () => (await page.evaluate(() => window.skaz.bbStatus())).phase === 'ready', 'bb library bootstrap');
  assert.deepEqual(await page.evaluate(() => window.skaz.bbStatus()), { phase: 'ready' });

  const dataDir = join(profile, 'bb');
  const workspace = await realpath(join(profile, 'Documents', 'Agent Workspace'));
  const libraryRoot = await realpath(ready.data.root);
  assert.notEqual(workspace, libraryRoot);
  assert.ok(!workspace.startsWith(`${libraryRoot}/`));
  const ownerLibrary = (await readFile(join(dataDir, 'skaz-primary-library'), 'utf8')).trim();
  assert.equal(ownerLibrary, ready.data.library_id);
  const hostId = (await readFile(join(dataDir, 'host-id'), 'utf8')).trim();
  const sqlite = new DatabaseSync(join(dataDir, 'bb.db'), { readOnly: true });
  try {
    const projects = sqlite.prepare(`
      SELECT projects.id FROM projects JOIN project_sources ON project_sources.project_id = projects.id
      WHERE projects.deleted_at IS NULL AND projects.name = 'Agent Workspace'
        AND project_sources.type = 'local_path' AND project_sources.host_id = ? AND project_sources.path = ?
    `).all(hostId, workspace);
    assert.equal(projects.length, 1, 'Expected one local Agent Workspace project on each launch');
    const plugin = sqlite.prepare("SELECT version, enabled FROM plugins WHERE id = 'skaz'").get();
    assert.equal(plugin?.enabled, 1);
    assert.equal(plugin?.version, '0.4.2');
    const settings = sqlite.prepare("SELECT value FROM plugin_settings WHERE plugin_id = 'provider-codex' AND key = 'memoryEnabled'").get();
    assert.equal(JSON.parse(settings.value), false);
    return { phase: 'ready', projectId: projects[0].id, libraryId: ownerLibrary, codexMemory: false, plugin: 'skaz' };
  } finally { sqlite.close(); }
}
