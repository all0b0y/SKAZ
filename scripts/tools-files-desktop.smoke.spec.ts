import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchIsolatedSmoke } from './isolatedSmoke';
import { createSmokeLibrary } from './kb-onboarding';
import type { KbToolsSettings } from '../frontend/src/api/kb/types.gen';
import type {} from '../frontend/src/api/bridge';

test('desktop persists skill settings after restart and keeps a dropped SKILL.md as an attachment', async () => {
  const info = test.info();
  test.setTimeout(180_000);
  const profile = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'skaz-desktop-tools-')));
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'skaz-desktop-tools-home-')));
  const launch = () => launchIsolatedSmoke('skaz-desktop-tools-', {
    profile, keepProfile: true,
    env: { HOME: home, CFFIXED_USER_HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', SHELL: '/usr/bin/false' },
  });
  let expectedHumanizer: string | null = null;
  try {
    for (const first of [true, false]) {
      const run = await launch();
      try {
        const page = await run.app.firstWindow();
        await expect.poll(async () => {
          const status = await page.evaluate(() => window.skaz.getBackendStatus());
          if (status.phase === 'error') { throw new Error(status.detail); }
          return status.phase;
        }, { timeout: 45_000 }).toBe('ready');
        if (first) { await createSmokeLibrary(page); }
        await expect.poll(() => page.evaluate(() => window.skaz.bbStatus?.()), { timeout: 45_000 }).toEqual({ phase: 'ready' });
        const marker: unknown = JSON.parse(readFileSync(path.join(profile, 'bb', 'bb-app-runtime.json'), 'utf8'));
        if (!marker || typeof marker !== 'object' || !('serverUrl' in marker)
          || typeof marker.serverUrl !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(marker.serverUrl)) {
          throw new Error('Missing private BB loopback URL');
        }
        const unauthorized = await fetch(new URL('/api/v1/hosts', marker.serverUrl), {
          redirect: 'error', signal: AbortSignal.timeout(5000),
        });
        expect(unauthorized.status).toBe(401);
        await unauthorized.body?.cancel();

        await expect(page.getByRole('navigation', { name: 'Sections' })).toBeVisible();
        await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,');
        const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
        await settings.getByRole('button', { name: 'Tools', exact: true }).click();
        // Native setup can only add a checked source. Cancel both forms,
        // then prove that dropping a local SKILL.md never invokes either path.
        for (const skill of [false, true]) {
          if (skill) { await settings.getByRole('tab', { name: /^Skills/u }).click(); }
          await settings.getByRole('button', { name: skill ? 'Add skill' : 'Add MCP', exact: true }).click();
          const form = page.getByRole('dialog', { name: skill ? 'Add a skill' : 'Add an MCP connection' });
          const check = form.getByRole('button', { name: 'Check source' });
          await expect(check).toBeDisabled();
          await form.getByRole('textbox').fill('https://community.test/' + (skill ? 'SKILL.md' : 'mcp'));
          await expect(check).toBeEnabled();
          await expect(form.getByRole('button', { name: 'Add', exact: true })).toHaveCount(0);
          await form.getByRole('button', { name: 'Cancel' }).click();
          await expect(form).toHaveCount(0);
        }
        const installed = settings.getByRole('group', { name: 'Humanizer', exact: true });
        const humanizer = installed.getByRole('switch', { name: 'Humanizer', exact: true });
        await expect(humanizer).toBeVisible();
        await installed.getByRole('button', { name: 'Details', exact: true }).click();
        await expect(installed.getByRole('region', { name: 'Applies to', exact: true })).toBeVisible();
        if (!first) {
          expect(expectedHumanizer).not.toBeNull();
          await expect(humanizer).toHaveAttribute('aria-checked', expectedHumanizer ?? '');
          await expect(settings.getByRole('switch', { name: 'Lecture brief' })).toHaveCount(0);
          continue;
        }
        expectedHumanizer = await humanizer.getAttribute('aria-checked') === 'true' ? 'false' : 'true';
        await humanizer.click();
        await expect(humanizer).toHaveAttribute('aria-checked', expectedHumanizer);
        await page.screenshot({ path: info.outputPath('installed-skills.png') });
        await settings.getByRole('button', { name: 'Close', exact: true }).click();

        const chats = page.getByRole('region', { name: 'Chats', exact: true });
        if (!await chats.isVisible()) { await page.getByRole('button', { name: 'Chats', exact: true }).first().click(); }
        await chats.getByRole('button', { name: 'New chat', exact: true }).click();
        const chat = page.getByRole('region', { name: 'Chat', exact: true });
        const editor = chat.getByRole('textbox', { name: 'Message' });
        await expect(editor).toBeVisible();
        const file = path.join(profile, 'Documents', 'SKILL.md');
        const fixture = '---\nname: Lecture brief\ndescription: Summarize a lecture.\n---\nUse short paragraphs.\n';
        writeFileSync(file, fixture);
        await expect(chat.getByRole('log', { name: 'Conversation' })).toBeVisible();
        const box = await editor.boundingBox();
        if (!box) { throw new Error('Chat drop surface is not visible'); }
        const drag = {
          x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2),
          data: { items: [], files: [file], dragOperationsMask: 1 },
        };
        const cdp = await page.context().newCDPSession(page);
        try {
          await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', ...drag });
          await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', ...drag });
          await expect(page.getByText('Drop files to attach')).toBeVisible();
          await cdp.send('Input.dispatchDragEvent', { type: 'drop', ...drag });
        } finally { await cdp.detach(); }
        const ready = chat.getByRole('list', { name: 'Draft attachments' }).locator('[data-state="ready"]');
        await expect(ready).toHaveCount(1);
        await expect(ready.getByText('SKILL.md', { exact: true })).toBeVisible();
        expect(createHash('sha256').update(readFileSync(file)).digest('hex'))
          .toBe(createHash('sha256').update(fixture).digest('hex'));
        const saved = await page.evaluate(async () => ({
          skills: await window.skaz.request<KbToolsSettings>({ method: 'GET', path: '/kb/settings/tools' }),
          chats: await window.skaz.request<number>({ method: 'GET', path: '/kb/chats/count' }),
        }));
        expect(saved.skills).toMatchObject({ ok: true, data: { skills: [{ id: 'humanizer', built_in: true }] } });
        expect(saved.chats).toMatchObject({ ok: true, data: 0 });
      } finally { await run.close(); }
    }
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 60, retryDelay: 250 });
    rmSync(home, { recursive: true, force: true, maxRetries: 60, retryDelay: 250 });
  }
});
