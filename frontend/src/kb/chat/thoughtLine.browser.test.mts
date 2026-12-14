import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import type { TestContext } from 'node:test';
import { chromium, expect } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { createServer } from 'vite';
import type { ViteDevServer } from 'vite';
import type { FakeWorld } from '../test/fakeKb';

declare global {
  interface Window { __kbFake: { world: FakeWorld } }
}

let server: ViteDevServer;
let browser: Browser;
let origin: string;

before(async () => {
  server = await createServer({
    configFile: false, envFile: false, root: resolve('frontend'),
    cacheDir: resolve('.dev/vite-cache/thought-line'),
    resolve: { alias: { '@': resolve('frontend/src') } },
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
  });
  await server.listen();
  const address = server.httpServer?.address();
  assert.ok(address && typeof address !== 'string');
  origin = 'http://127.0.0.1:' + address.port;
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  await server?.close();
});

async function openChat(t: TestContext, longHistory = false, reducedMotion: 'reduce' | 'no-preference' = 'no-preference') {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, reducedMotion });
  const errors: Array<string> = [];
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/*', (route) => {
    if (new URL(route.request().url()).origin === origin) { return route.continue(); }
    errors.push('External request: ' + route.request().url());
    return route.abort();
  });
  await page.addInitScript(() => localStorage.setItem('skaz.kb.prefs', JSON.stringify({ motion: 'full' })));
  await page.goto(origin + '/src/kb/test/harness.html');
  const choice = page.getByRole('button', { name: /Why is there a logarithm/ });
  await choice.waitFor();
  await page.evaluate((long) => {
    const chat = window.__kbFake.world.chats.find((c) => c.id === 'c1')!;
    const [question, answer] = chat.messages;
    chat.messages = Array.from({ length: long ? 18 : 1 }, (_, i) => ({ ...question!, id: 'q' + i, seq: i + 1 }));
    chat.messages.push({
      ...answer!, seq: chat.messages.length + 1, state: 'streaming',
      parts: Array.from({ length: 18 }, (_, i) => ({
        type: 'tool', name: 'skaz_search', label: 'Search sample ' + (i + 1), status: 'done',
      })),
    });
    chat.state = 'answering';
    window.__kbFake.world.chatEvents.c1 = [];
  }, longHistory);
  await choice.click();
  const trigger = page.locator('.th__sum');
  await expect(trigger).toBeVisible();
  const log = page.getByRole('log', { name: 'Conversation' });
  // Let the tab-switch entrance finish before measuring the row in viewport coordinates.
  await log.evaluate((el) => Promise.allSettled(el.getAnimations().map((a) => a.finished)).then(() => {}));
  const composer = page.getByRole('textbox', { name: 'Message', exact: true });
  return { page, trigger, log, composer };
}

async function append(page: Page, kind: 'tool' | 'text') {
  await page.evaluate((kind) => {
    const { world } = window.__kbFake;
    const chat = world.chats.find((c) => c.id === 'c1')!;
    const event = { seq: ++chat.cursor, message_id: chat.messages.at(-1)!.id };
    world.chatEvents.c1!.push(kind === 'tool'
      ? { ...event, type: 'part', part: { type: 'tool', name: 'skaz_search', label: 'Search sample 19', status: 'done' } }
      : { ...event, type: 'delta', text: 'A streamed paragraph.\n\n'.repeat(12) });
  }, kind);
}

void test('the live summary opens one ordered trace that grows as a step arrives', async (t) => {
  const { page, log, trigger } = await openChat(t, true);
  const rows = log.locator('.th__fold ol > li');
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect(trigger.getByRole('timer')).toBeVisible();
  await trigger.hover();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.press('Enter');
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await expect(rows.locator('.call__lb')).toHaveText(Array.from({ length: 18 }, (_, i) => `Search sample ${i + 1}`));
  await append(page, 'tool');
  await expect(rows).toHaveCount(19);
  await expect(rows.last()).toHaveText(/Search sample 19/);
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await trigger.press('Space');
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect(log.getByRole('list')).toHaveCount(0);
});

void test('a sticky chat keeps the last reply visible as a six-line draft and a smaller window shrink the log', async (t) => {
  const { page, log, composer } = await openChat(t, true);
  await append(page, 'text');
  const lastLine = log.getByText('A streamed paragraph.', { exact: true }).last();
  const height = () => log.evaluate((el) => el.clientHeight);
  const gap = () => log.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  const expectSticky = async () => {
    await expect.poll(gap).toBeLessThanOrEqual(1);
    await expect(lastLine).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('button', { name: 'Return to the latest message' })).toHaveCount(0);
  };
  await expect(lastLine).toBeVisible();
  await expectSticky();
  const initialHeight = await height();
  await composer.focus();
  await page.keyboard.insertText('one\ntwo\nthree\nfour\nfive\nsix');
  await expect.poll(height).toBeLessThan(initialHeight);
  await expectSticky();
  const draftHeight = await height();
  await page.setViewportSize({ width: 1200, height: 570 });
  await expect.poll(height).toBeLessThan(draftHeight);
  await expectSticky();
});

void test('resizing leaves a reader who scrolled up at their reading position', async (t) => {
  const { page, log } = await openChat(t, true);
  await log.hover();
  await page.mouse.wheel(0, -480);
  await expect(page.getByRole('button', { name: 'Return to the latest message' })).toBeVisible();
  const top = await log.evaluate((el) => el.scrollTop);
  const height = await log.evaluate((el) => el.clientHeight);
  await page.setViewportSize({ width: 1200, height: 570 });
  await expect.poll(() => log.evaluate((el) => el.clientHeight)).toBeLessThan(height);
  // Allow the resize observer and its React layout effect to run before checking the reading position.
  await page.evaluate(() => new Promise<void>((done) => { requestAnimationFrame(() => requestAnimationFrame(() => done())); }));
  assert.equal(await log.evaluate((el) => el.scrollTop), top);
});

void test('Find retains its Escape shortcut when the work trace is open', async (t) => {
  const { page, trigger, composer } = await openChat(t);
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await composer.press('Control+f');
  const find = page.getByRole('textbox', { name: 'Text to find in this chat' });
  await expect(find).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(find).toHaveCount(0);
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await expect(composer).toBeFocused();
});

void test('the live dot follows changes to the operating system motion preference', async (t) => {
  const { page, trigger } = await openChat(t, false, 'reduce');
  const dot = trigger.locator('.th__mark--live i');
  const label = trigger.locator('.th__label');
  for (const preference of ['reduce', 'no-preference', 'reduce'] as const) {
    await page.emulateMedia({ reducedMotion: preference });
    await expect(dot).toHaveCSS('animation-name', preference === 'reduce' ? 'none' : 'pulse');
    await expect(label).toHaveCSS('animation-name', preference === 'reduce' ? 'none' : 'shim');
  }
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
});
