import { chromium, expect, test } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';
import path from 'node:path';
import type { HarnessHandle } from '../frontend/src/kb/test/harness';
import type { KbFollowup } from '../frontend/src/api/kb/types.gen';

declare const window: Window & { __kbFake: HarnessHandle; releaseStop(): void; mutations: string[] };

test('isolates two chat queues and sends only the selected held row after Stop settles', async () => {
  const root = path.resolve(__dirname, '../frontend');
  const server = await createServer({ configFile: false, envFile: false, root, plugins: [react()], resolve: { alias: { '@': path.join(root, 'src') } }, server: { host: '127.0.0.1', port: 0, hmr: false } });
  const browser = await chromium.launch({ executablePath: chromium.executablePath() });
  try {
    await server.listen();
    const page = await browser.newPage();
    await page.goto(`${server.resolvedUrls!.local[0]}src/kb/test/harness.html?hold=1`);
    await page.getByRole('navigation', { name: 'Sections' }).waitFor();
    await page.evaluate(() => {
      const { world, services } = window.__kbFake;
      const c = world.chats.find(x => x.id === 'c1')!;
      world.agents.agents.find(a => a.id === c.engine)!.personal_profile_available = true;
      services.agents.setState({ agents: structuredClone(world.agents) });
      c.state = 'answering'; c.messages[1]!.state = 'streaming';
      const rows: KbFollowup[] = ['A', 'B'].map(text => ({ id: text, kind: 'next', answer_id: c.messages[1]!.id, text: `Question ${text}`, state: 'queued' }));
      const original = services.bridge.request.bind(services.bridge);
      window.mutations = [];
      services.bridge.request = async req => {
        const { method, path: url } = req;
        if (url.startsWith('/kb/chats/') && method !== 'GET') { window.mutations.push(`${method} ${url}`); }
        if (url.endsWith('/stop')) {
          const result = await original(req); // The event arrives before the HTTP response.
          rows.forEach(row => { row.state = 'held'; });
          await new Promise<void>(resolve => { window.releaseStop = resolve; });
          return result;
        }
        if (url.endsWith('/followups') && method === 'GET') { return { ok: true, status: 200, data: structuredClone(url.includes('/c1/') ? rows : []) }; }
        if (url === '/kb/chats/c1/followups/B/send') {
          const row = rows.find(x => x.id === 'B')!; row.state = 'sent';
          return { ok: true, status: 200, data: { ...row } };
        }
        return original(req);
      };
    });
    const savedB = () => page.evaluate(() => JSON.stringify(window.__kbFake.world.chats.find(x => x.id === 'c4')));
    const before = await savedB();
    const chat = page.getByRole('region', { name: 'Chat', exact: true });
    const open = (name: string) => page.getByRole('region', { name: 'Chats', exact: true }).getByRole('button', { name: new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).click();
    const scroll = chat.getByRole('region', { name: 'Chat follow-ups' });
    const rows = scroll.getByRole('listitem');
    const a = 'Why is there a logarithm in the loss?';
    await open(a);
    await expect(rows).toHaveCount(2);
    const send = (i: number) => rows.nth(i).getByRole('button', { name: 'Send', exact: true });
    const attempt = async () => { await expect(send(0)).toBeDisabled(); await expect(send(1)).toBeDisabled(); await send(1).evaluate(b => (b as HTMLButtonElement).click()); };
    await attempt();
    await chat.getByRole('button', { name: 'Stop the answer' }).click();
    await page.waitForFunction(() => typeof window.releaseStop === 'function');
    await attempt(); await page.evaluate(() => window.releaseStop());
    await expect(send(1)).toBeEnabled();
    const editor = chat.getByRole('textbox', { name: 'Message' });
    await editor.fill('Keep this draft.');
    await expect(chat.getByRole('button', { name: /chat connection|personal profile|manage models/i })).toHaveCount(0);
    await page.getByRole('button', { name: /^Settings\b/i }).first().click();
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
    await settings.getByRole('button', { name: 'Chat', exact: true }).click();
    await expect(settings.getByRole('heading', { name: 'Chat profile' })).toBeVisible();
    await settings.getByRole('button', { name: 'Models', exact: true }).click();
    await settings.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(editor).toHaveText('Keep this draft.');
    await expect(rows).toHaveCount(2);
    await open('Exam preparation for ML');
    await expect(chat.getByRole('textbox', { name: 'Message' })).toBeVisible();
    await expect(chat.getByText('Question A', { exact: true })).toHaveCount(0);
    await expect(chat.getByText('Question B', { exact: true })).toHaveCount(0);
    await open(a); await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText('Question A'); await expect(rows.nth(1)).toContainText('Question B');
    expect(await page.evaluate(() => window.mutations)).toEqual([expect.stringMatching(/\/stop$/)]);
    await send(1).evaluate(b => { (b as HTMLButtonElement).click(); (b as HTMLButtonElement).click(); });
    await expect(rows).toHaveCount(1); await expect(rows).toContainText('Question A');
    expect(await page.evaluate(() => window.mutations)).toEqual([expect.stringMatching(/\/stop$/), 'POST /kb/chats/c1/followups/B/send']);
    expect(await savedB()).toBe(before);
  } finally { await browser.close(); await server.close(); }
});
