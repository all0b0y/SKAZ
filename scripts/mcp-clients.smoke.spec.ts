import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { BrowserWindow } from 'electron';
import { Agent, request } from 'node:http';
import { launchIsolatedSmoke } from './isolatedSmoke';
import type {} from '../frontend/src/api/bridge';
import type { KbMaterialAdded } from '../frontend/src/api/kb/types.gen';

// Real desktop, backend, and a separate Streamable HTTP client. No model or paid request.
async function seed(page: Page, title: string, text: string): Promise<string> {
  const result = await page.evaluate(({ title, text }) => window.skaz.request<KbMaterialAdded>({
    method: 'POST', path: '/kb/materials/text', body: { title, text, folder_id: 'fld-inbox', to_wiki: false },
  }), { title, text });
  if (!result.ok) { throw new Error(`Could not create fixture material (${result.status}).`); }
  return result.data.material.id;
}

type SmokeMcpParams = Record<string, never>
  | { protocolVersion: string; capabilities: Record<string, never>; clientInfo: { name: string; version: string } }
  | { name: string; arguments: { query: string } | { material_id: string; seg: number } };

function send(agent: Agent, url: string, token: string, method: string, params: SmokeMcpParams) {
  return new Promise<{ status: number; body: string; reused: boolean }>((resolve, reject) => {
    const req = request(url, { agent, method: 'POST', headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    } }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (data: string) => { body += data; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body, reused: req.reusedSocket }));
      response.on('error', reject);
    });
    req.setTimeout(5000, () => req.destroy(new Error('MCP request timed out.')));
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
  });
}

test('external client reads selected material and is revoked on the same connection', async () => {
  const info = test.info();
  test.setTimeout(90_000);
  const { app, close } = await launchIsolatedSmoke('skaz-external-mcp-');
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const page = await app.firstWindow();
    const welcome = page.getByRole('dialog', { name: 'Welcome to SKAZ' });
    await welcome.getByRole('button', { name: 'Next' }).click();
    await welcome.getByRole('button', { name: 'Skip' }).click();
    await welcome.getByRole('button', { name: 'Skip' }).click();
    await welcome.getByRole('button', { name: 'Create library' }).click();
    await welcome.getByRole('button', { name: 'Open SKAZ' }).click();
    const allowed = await seed(page, 'Allowed lecture', '# Allowed lecture\n\nThermodynamics quote alpha.');
    const denied = await seed(page, 'Private lecture', '# Private lecture\n\nThermodynamics quote beta.');
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,');
    const settings = page.getByRole('dialog', { name: 'Settings' });
    await settings.getByRole('button', { name: 'Tools', exact: true }).click();
    await page.getByRole('button', { name: 'External MCP clients' }).click();
    await page.getByRole('button', { name: 'Add client' }).click();
    const grant = page.getByRole('dialog', { name: 'Grant MCP access' });
    await grant.getByLabel('Client name').fill('Terminal smoke');
    await expect(grant.getByRole('checkbox', { name: 'Private lecture' })).not.toBeChecked();
    await grant.getByRole('checkbox', { name: 'Allowed lecture' }).check();
    await grant.screenshot({ path: info.outputPath('grant-read-access.png'), animations: 'disabled' });
    await grant.getByRole('button', { name: 'Grant read access' }).click();
    const connected = page.getByRole('dialog', { name: 'Connect MCP client' });
    const url = await connected.getByLabel('Server URL').inputValue();
    const token = await connected.getByLabel('Bearer token').inputValue();
    await connected.getByRole('button', { name: 'Done' }).click();

    const window = await app.browserWindow(page);
    await window.evaluate((win: BrowserWindow) => { win.hide(); });
    const mcp = (method: string, params: SmokeMcpParams) => send(agent, url, token, method, params);
    const init = await mcp('initialize', { protocolVersion: '2025-11-25', capabilities: {},
      clientInfo: { name: 'isolated smoke', version: '1' } });
    expect(init.status).toBe(200);
    const tools = await mcp('tools/list', {});
    expect(tools.body).toContain('skaz_get_fragment');
    expect(tools.body).not.toContain('skaz_chat_start');
    const search = await mcp('tools/call', { name: 'skaz_search', arguments: { query: 'Thermodynamics' } });
    expect(search.body).toContain(allowed);
    expect(search.body).not.toContain(denied);
    const fragment = (id: string, seg: number) => mcp('tools/call', { name: 'skaz_get_fragment',
      arguments: { material_id: id, seg } });
    const seg = Number(new RegExp(`${allowed}:seg-(\\d+)`).exec(search.body)?.[1]);
    expect(seg).toBeGreaterThan(0);
    const quote = await fragment(allowed, seg);
    expect(quote.body).toContain('Thermodynamics quote alpha.');
    expect(quote.body).toContain(`${allowed}:seg-${seg}`);
    const source = quote.body.match(/skaz:\/\/source\/lib-[a-zA-Z0-9-]+\/mat-[a-zA-Z0-9-]+\/[1-9]\d*/u)?.[0];
    expect(source).toBeTruthy();
    const refusal = await fragment(denied, seg);
    expect(refusal.body).toContain('"isError":true');
    expect(refusal.body).not.toContain('quote beta');

    await window.evaluate((win: BrowserWindow) => { win.show(); });
    await page.getByRole('button', { name: 'Revoke Terminal smoke' }).click();
    await expect(page.getByText('No clients have access.')).toBeVisible();
    const revoked = await fragment(allowed, seg);
    expect(revoked.status).toBe(401);
    expect(revoked.reused).toBe(true);
    // The portable URL is a navigation target, not a credential. Route it into this isolated
    // Electron instance, never into the system's installed SKAZ or another user's profile.
    await page.keyboard.press('Escape');
    await app.evaluate(({ app: main }, link) => {
      main.emit('open-url', { preventDefault() {} }, link);
    }, source!);
    const doc = page.getByRole('complementary', { name: 'Document' });
    await expect(doc.getByText('Thermodynamics quote alpha.', { exact: false }).first()).toBeVisible();
    await expect(doc.getByRole('button', { name: 'Open full material' })).toBeVisible();
    await expect(doc.locator('[data-seg]')).not.toHaveCount(0);
  } finally {
    agent.destroy();
    await close();
  }
});
