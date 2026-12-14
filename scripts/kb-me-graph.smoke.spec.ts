import { execFile } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { launchIsolatedSmoke } from './isolatedSmoke';
import { createSmokeLibrary } from './kb-onboarding';
import type {} from '../frontend/src/api/bridge';

const instruction = 'When introducing a term, give one example.';
const transcript = 'Synthetic legacy message remains readable.';
const run = promisify(execFile);

async function seedLegacyHistory(profile: string) {
  const backend = resolve(__dirname, '../backend');
  const { stdout } = await run(resolve(backend, '.venv/bin/python'), [
    resolve(__dirname, 'kb-me-legacy-fixture.py'), profile,
  ], {
    cwd: backend,
    env: { HOME: profile, TMPDIR: tmpdir(), PYTHONPATH: resolve(backend, 'src') },
    timeout: 20_000,
  });
  const chatId = stdout.trim();
  expect(chatId).toMatch(/^chat-[a-zA-Z0-9_-]+$/);
  return chatId;
}

test('Settings Me uses the default graph over the Electron bridge', async () => {
  const testInfo = test.info();
  test.setTimeout(90_000);
  // Both launches read local history. Provider discovery must neither read the
  // operator's npm configuration nor wait on registry retries across the restart.
  const home = testInfo.outputPath('home');
  await mkdir(home, { recursive: true });
  await writeFile(resolve(home, '.npmrc'), 'offline=true\n');
  const env = { HOME: home, CFFIXED_USER_HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', SHELL: '/usr/bin/false' };
  const first = await launchIsolatedSmoke('skaz-me-graph-', { keepProfile: true, env });
  let close: (() => Promise<void>) | undefined = first.close;
  try {
    let page = await first.app.firstWindow();
    await createSmokeLibrary(page);

    await first.close();
    close = undefined;
    const chatId = await seedLegacyHistory(first.profile);
    const reopened = await launchIsolatedSmoke('skaz-me-graph-', { profile: first.profile, keepProfile: true, env });
    close = reopened.close;
    page = await reopened.app.firstWindow();
    await expect.poll(async () => {
      const status = await page.evaluate(() => window.skaz.getBackendStatus());
      if (status.phase === 'error') { throw new Error(status.detail); }
      return status.phase;
    }, { timeout: 45_000 }).toBe('ready');

    const history = await page.evaluate((id) => window.skaz.bbChat?.({ op: 'snapshot', chatId: id }), chatId);
    expect(history).toEqual({ kind: 'legacy', chatId });
    await page.getByRole('region', { name: 'Chats' })
      .getByRole('button', { name: /Synthetic historical chat/ }).first().click();
    const openedChat = page.getByRole('region', { name: 'Chat', exact: true });
    await expect(openedChat.getByText(transcript, { exact: true })).toBeVisible();
    await expect(openedChat.getByText('This conversation is read-only.')).toBeVisible();
    const legacyWrite = await page.evaluate(() => window.skaz.request({ method: 'POST', path: '/kb/chats', body: {} }));
    expect(legacyWrite.ok).toBe(false);

    await page.keyboard.press('Meta+,');
    const settings = page.getByRole('dialog', { name: 'Settings' });
    await settings.getByRole('button', { name: 'ME Graph', exact: true }).click();
    await expect(settings.getByRole('heading', { name: 'What you told me' })).toBeVisible();
    await expect(settings.getByRole('heading', { name: 'Patterns' })).toBeVisible();

    await settings.getByRole('button', { name: 'Access & learning' }).click();
    const study = settings.getByRole('switch', { name: 'Learn from Study' });
    const chat = settings.getByRole('switch', { name: 'Learn from Chat' });
    await expect(study).toBeChecked();
    await expect(chat).toBeChecked();
    await study.click();
    await expect(study).not.toBeChecked();
    await expect(chat).toBeChecked();

    const addEntry = settings.getByRole('region', { name: 'What you told me' }).getByRole('button', { name: 'Add', exact: true });
    await addEntry.click();
    await settings.getByRole('textbox', { name: 'Instruction or fact' }).fill(instruction);
    await settings.getByRole('combobox', { name: 'Applies in' }).selectOption('chat');
    await settings.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(settings.getByText(instruction, { exact: true })).toBeVisible();
    const why = settings.getByRole('button', { name: 'Why this?', exact: true });
    await why.focus();
    await page.keyboard.press('Enter');
    await expect(settings.getByText('You added this entry in Me.')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(why).toBeFocused();

    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 390, height: 760, deviceScaleFactor: 1, mobile: false,
      });
      await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(390);
      await expect(settings.getByRole('combobox', { name: 'Settings section' })).toHaveValue('me');
      for (const theme of ['light', 'dark']) {
        await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
        await expect(settings.getByText(instruction, { exact: true })).toBeVisible();
        await why.click();
        await expect(settings.getByText('You added this entry in Me.')).toBeVisible();
        const fits = await settings.locator('.kb-settings__content').evaluate(
          (el) => el.scrollWidth <= el.clientWidth + 1,
        );
        expect(fits, theme).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`me-${theme}.png`), animations: 'disabled' });
        await page.keyboard.press('Escape');
      }
    } finally {
      await cdp.detach();
    }

    const opposite = 'When introducing a term, skip examples.';
    await addEntry.click();
    await settings.getByRole('textbox', { name: 'Instruction or fact' }).fill(opposite);
    await settings.getByRole('combobox', { name: 'Applies in' }).selectOption('chat');
    await settings.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(settings.getByText(/Conflicting instructions/)).toHaveCount(2);
    await settings.getByRole('button', { name: 'Why this?', exact: true }).first().click();
    await expect(settings.getByText(/This conflicts with/)).toContainText(opposite);
    await page.keyboard.press('Escape');

    await settings.getByRole('button', { name: 'Erase…', exact: true }).click();
    await settings.getByRole('button', { name: 'Erase all Me data' }).click();
    await expect(study).not.toBeChecked();
    await expect(chat).not.toBeChecked();
    await expect(settings.getByText(instruction, { exact: true })).toHaveCount(0);
  } finally {
    await close?.();
    await rm(first.profile, { recursive: true, force: true, maxRetries: 60, retryDelay: 250 });
  }
});
