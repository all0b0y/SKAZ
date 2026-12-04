import { expect, test, chromium } from '@playwright/test';
import type { Browser, Page, Locator } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';
import type { ViteDevServer } from 'vite';
import type { KbServices } from '../frontend/src/kb/state/context';

// The real renderer/CSS and real Chromium pointer/HTML DnD over the established offline bridge.
// No microphone, provider or user profile is involved. Model quality is not under test.
const root = path.resolve(__dirname, '..');
const shots = process.env.SKAZ_SELECTION_SHOTS ?? path.join(root, '.runtime', 'shots', 'kb-selection');
interface Harness {
  __kbFake: { services: KbServices; world: { materials: Array<{ id: string; folder_id: string }> } };
  __selectionDrags: Array<string>;
  __selectionNative: Array<{ type: string; time: number; prevented: boolean }>;
}
declare const window: Window & Harness;

let server: ViteDevServer;
let browser: Browser;
let page: Page;
let base = '';
const errors: Array<string> = [];

test.describe.configure({ mode: 'serial' });
test.beforeAll(async () => {
  test.info().setTimeout(120_000);
  fs.mkdirSync(shots, { recursive: true });
  server = await createServer({ configFile: false, root: path.join(root, 'frontend'), plugins: [react()],
    resolve: { alias: { '@': path.join(root, 'frontend/src') } },
    server: { port: 0, host: '127.0.0.1' }, logLevel: 'error' });
  await server.listen();
  const address = server.httpServer!.address();
  base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  browser = await chromium.launch();
  page = await browser.newPage({ deviceScaleFactor: 2 });
  page.setDefaultTimeout(5000);
  page.on('console', (msg) => { if (msg.type() === 'error') { errors.push(msg.text()); } });
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.addInitScript(() => {
    const drags: Array<string> = [];
    const native: Harness['__selectionNative'] = [];
    Object.assign(window, { __selectionDrags: drags, __selectionNative: native });
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'dragstart', 'dragover', 'drop', 'dragend']) {
      document.addEventListener(type, (event) => {
        const entry = { type, time: performance.now(), prevented: event.defaultPrevented };
        native.push(entry);
        queueMicrotask(() => { entry.prevented = event.defaultPrevented; });
      }, true);
    }

    document.addEventListener('dragstart', (event) => {
      const payload = event.dataTransfer?.getData('application/x-skaz-items');
      if (payload) { drags.push(payload); }
    });
  });
});
test.afterAll(async () => { await browser?.close(); await server?.close(); });

async function snapshot(name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(shots, `${name}.png`), animations: 'disabled' });
}

/** Bound boxes before the press; the optional hold deliberately lasts past the old threshold. */
async function nativeDrag(source: Locator, target: Locator, hold = false) {
  await source.scrollIntoViewIfNeeded();
  await target.scrollIntoViewIfNeeded();
  const start = await source.boundingBox();
  if (!start) { throw new Error('Native drag endpoints are not visible'); }
  await page.evaluate(() => { window.__selectionNative.length = 0; });
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  if (hold) {
    await page.waitForTimeout(450);
    await expect(source).toHaveAttribute('aria-selected', 'true');
  }
  const end = await target.boundingBox();
  if (!end) { throw new Error('The destination folder is hidden'); }
  await page.mouse.move(start.x + start.width / 2 + 12, start.y + start.height / 2, { steps: 2 });
  await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 8 });
  await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2);
  await page.mouse.up();
  const events = await page.evaluate(() => window.__selectionNative);
  const traceFile = path.join(shots, `native-events-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(traceFile, JSON.stringify({ test: test.info().title, start, end, events }, null, 2));
  await test.info().attach('native-drag-events', { path: traceFile, contentType: 'application/json' });
  const down = events.find((e) => e.type === 'pointerdown');
  const drag = events.find((e) => e.type === 'dragstart');
  expect(down).toBeDefined();
  expect(drag).toBeDefined();
  if (hold) { expect(drag!.time - down!.time).toBeGreaterThan(350); }
  expect(drag!.prevented).toBe(false);
  expect(events.some((e) => e.type === 'drop')).toBe(true);
}

test('native material drag still moves a row after holding — dark 820 off', async () => {
  await page.setViewportSize({ width: 820, height: 900 });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' });
  for (const hold of [false, true]) {
    await page.goto(`${base}/src/kb/test/harness.html?hold=1`);
    await expect(page.getByRole('navigation', { name: 'Sections' })).toBeVisible();
    await page.evaluate(() => {
      const { services } = window.__kbFake;
      services.prefs.getState().set({ theme: 'dark', motion: 'off', section: 'materials' });
    });
    const materials = page.getByRole('region', { name: 'Materials', exact: true });
    const source = materials.locator('[data-sel-id="m3"]');
    const folder = materials.getByRole('list', { name: 'Folders' }).getByRole('button', { name: /^Physics/ });
    await expect(source).toBeVisible();
    await nativeDrag(source, folder, hold);
    await expect.poll(() => page.evaluate(() => window.__kbFake.world.materials.find((m) => m.id === 'm3')?.folder_id)).toBe('phys');
  }
});

for (const theme of ['light', 'dark'] as const) { for (const width of [1440, 1024, 820]) {
  for (const motion of ['full', 'calm', 'off'] as const) {
    test(`selection gestures — ${theme} ${width} ${motion}`, async () => {
      const firstError = errors.length;
      const tag = `${theme}-${width}-${motion}`;
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'no-preference' });
      await page.goto(`${base}/src/kb/test/harness.html?hold=1`);
      await page.evaluate(() => localStorage.clear());
      await page.goto(`${base}/src/kb/test/harness.html?hold=1`);
      await expect(page.getByRole('navigation', { name: 'Sections' })).toBeVisible();
      expect(await page.evaluate(() => window.__kbFake.world.materials.map((m) => m.id)))
        .toEqual(expect.arrayContaining(['m1', 'm2', 'm3']));
      await page.evaluate(({ theme, motion }) => Object.assign(document.documentElement.dataset, { theme, motion }), { theme, motion });
      await page.evaluate(() => document.fonts.ready);
      const side = page.getByRole('region', { name: 'Chats', exact: true });
      const first = side.locator('[data-sel-id="c3"]');
      const button = first.locator('button.kb-row');
      const identity = await first.elementHandle();
      await expect(button).not.toHaveClass(/is-current/);
      const point = (await button.boundingBox())!;
      await page.mouse.move(point.x + point.width / 2, point.y + point.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(450);
      await expect(side.getByRole('toolbar')).toHaveCount(1);
      await expect(first).toHaveAttribute('aria-selected', 'true');
      await expect(button).not.toHaveClass(/is-current/);
      await page.mouse.up();
      await expect(button).not.toHaveClass(/is-current/);
      await expect(side.getByRole('button', { name: 'Select', exact: true })).toHaveCount(0);
      const bar = side.getByRole('toolbar', { name: 'Selection actions' });
      await expect(bar.getByRole('button', { name: 'Delete', exact: true })).toBeVisible();
      await expect(bar).toHaveAccessibleDescription(/^1 selected/);
      await expect(first).toHaveAttribute('aria-selected', 'true');
      expect(await bar.evaluate(el => el.closest('header') === null && !!el.closest('[data-selection-surface]'))).toBe(true);
      expect(await first.evaluate((el, before) => el === before, identity)).toBe(true);

      const circle = await first.locator('.kb-selslot .kb-selbox').evaluate((el) => ({ radius: Number.parseFloat(getComputedStyle(el).borderTopLeftRadius), width: el.getBoundingClientRect().width }));
      expect(circle.radius).toBeGreaterThanOrEqual(circle.width / 2);
      await snapshot(`chats-${tag}`);
      await bar.getByRole('button', { name: 'Done' }).click();
      await expect(side.getByRole('toolbar')).toHaveCount(0);
      await expect(button).toBeFocused();
      await identity?.dispose();

      // Movement takes the actual native HTML DnD path, with its existing payload.
      await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: /^Materials/ }).click();
      const materials = page.getByRole('region', { name: 'Materials', exact: true });
      const source = materials.locator('[data-sel-id="m3"]');
      const folder = materials.getByRole('list', { name: 'Folders' }).getByRole('button', { name: /^Physics/ });
      await expect(source).toBeVisible();
      await nativeDrag(source, folder);

      await expect.poll(() => page.evaluate(() => window.__kbFake.world.materials.find((m) => m.id === 'm3')?.folder_id)).toBe('phys');
      const drags = await page.evaluate(() => window.__selectionDrags);
      const payloads = drags.map((payload) => {
        const decoded: unknown = JSON.parse(payload);
        return decoded;
      });
      expect(payloads).toContainEqual([{ type: 'material', id: 'm3' }]);

      await materials.getByTestId('all-materials').click();
      const all = page.getByRole('region', { name: 'All materials' });
      await expect(all.getByRole('grid', { name: 'Materials' })).toBeVisible();
      const tableRows = all.locator('tbody [data-sel-id]');
      await tableRows.first().getByRole('button').first().click({ modifiers: ['Meta'] });
      await expect(all.getByRole('toolbar', { name: 'Selection actions', description: /^1 selected/ })).toBeVisible();
      const allBar = all.getByRole('toolbar');
      await allBar.getByRole('button', { name: 'More actions' }).click();
      await page.getByRole('menuitem', { name: 'Select all', exact: true }).click();
      await expect(all.locator('tbody [aria-selected="true"]')).toHaveCount(await tableRows.count());
      await allBar.getByRole('button', { name: 'More actions' }).click();
      await page.getByRole('menuitem', { name: 'Deselect all', exact: true }).click();
      await expect(allBar).toHaveCount(0);
      await expect(page.getByRole('menu', { name: 'Actions' })).toHaveCount(0);
      const tableIds = await tableRows.evaluateAll((rows) => rows.map((r) => r.getAttribute('data-sel-id')));
      const body = (await all.locator('[data-sel-list]').boundingBox())!;
      const top = (await tableRows.first().boundingBox())!;
      await page.mouse.move(body.x + body.width - 20, body.y + body.height - 20);
      await page.mouse.down();
      await page.mouse.move(top.x + 25, top.y + 10, { steps: 8 });
      await expect(page.locator('.kb-selection-band')).toBeVisible();
      expect(await all.locator('[data-sel-list]').evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('none');
      await expect.poll(() => all.locator('[data-sel-id][aria-selected="true"]').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-sel-id')))).toEqual(tableIds);
      const bottom = (await tableRows.last().boundingBox())!;
      await page.mouse.move(bottom.x + 25, bottom.y + bottom.height / 2, { steps: 5 });
      await expect.poll(() => all.locator('[data-sel-id][aria-selected="true"]').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-sel-id')))).toEqual(tableIds.slice(-1));
      await snapshot(`band-${tag}`);
      await page.mouse.up();
      await expect(page.locator('.kb-selection-band')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await all.getByRole('radio', { name: 'Cards' }).click();
      const card = all.getByRole('grid', { name: 'Materials' }).locator('[data-sel-id="m1"]');
      await card.locator('button.kb-amc').click({ modifiers: ['Meta'] });
      await expect(card).toHaveAttribute('aria-selected', 'true');
      await expect(all.getByRole('toolbar', { name: 'Selection actions', description: /^1 selected/ })).toBeVisible();
      expect(await all.getByRole('toolbar').evaluate((el) => el.closest('header') === null && !!el.closest('[data-selection-surface]'))).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const overflowing = await page.getByRole('toolbar', { name: 'Selection actions' }).evaluateAll((bars) => bars.filter((b) => {
        const r = b.getBoundingClientRect();
        const p = b.closest('[data-pane]')?.getBoundingClientRect();
        return p && (r.left < p.left - 1 || r.right > p.right + 1);
      }).map((b) => b.textContent));
      expect(overflowing).toEqual([]);
      await snapshot(`cards-${tag}`);
      await page.keyboard.press('Escape');

      // Wiki is one selection across kinds; the app-wide hint budget is already exhausted.
      await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: /^Wiki/ }).click();
      const wiki = page.getByRole('region', { name: 'Wiki', exact: true });
      const concept = wiki.getByRole('grid', { name: 'Concepts' }).locator('button.kb-row').first();
      await concept.click({ modifiers: ['Meta'] });
      await expect(wiki.getByRole('toolbar', { name: 'Selection actions', description: /^1 selected/ })).toBeVisible();
      await wiki.getByRole('button', { name: /^Notes\s*\d+$/ }).click();
      await wiki.getByRole('grid', { name: 'Notes' }).locator('button.kb-row').first().click({ modifiers: ['Meta'] });
      await expect(wiki.getByRole('toolbar', { name: 'Selection actions', description: /^2 selected/ })).toBeVisible();
      await expect(wiki.getByRole('toolbar')).toHaveCount(1);
      expect(await wiki.getByRole('toolbar').evaluate((el) => el.closest('header') === null && !!el.closest('[data-selection-surface]'))).toBe(true);

      await snapshot(`wiki-${tag}`);
      await page.keyboard.press('Escape');

      await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: /^Chats/ }).click();
      await page.getByRole('region', { name: 'Chats', exact: true }).getByRole('button', { name: /^All chats/ }).click();
      const chats = page.getByRole('region', { name: 'All chats', exact: true });
      const opened = await page.evaluate(() => window.__kbFake.services.chats.getState().currentId);
      await chats.getByRole('button', { name: /^Transformer paper review/ }).click({ modifiers: ['Meta'] });
      await expect(chats.getByRole('toolbar', { name: 'Selection actions', description: /^1 selected/ })).toBeVisible();
      expect(await chats.getByRole('toolbar').evaluate((el) => el.closest('header') === null && !!el.closest('[data-selection-surface]'))).toBe(true);
      expect(await page.evaluate(() => window.__kbFake.services.chats.getState().currentId)).toBe(opened);
      await snapshot(`all-chats-${tag}`);
      const actions = chats.getByRole('button', { name: 'More actions', exact: true });
      await actions.click();
      const menu = page.getByRole('menu', { name: 'Actions', exact: true });
      await expect(menu.getByRole('menuitem', { name: 'Deletion details…' })).toBeVisible();
      await page.keyboard.press('Escape');
      await chats.getByRole('toolbar').getByRole('button', { name: 'Delete' }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(chats.getByRole('button', { name: /^Transformer paper review/ })).toHaveCount(0);
      await page.getByRole('button', { name: 'Undo' }).click();
      await expect(chats.getByRole('button', { name: /^Transformer paper review/ })).toBeVisible();
      expect(errors.slice(firstError)).toEqual([]);
    });
  }
} }

for (const { width, theme } of [{ width: 1440, theme: 'light' }, { width: 820, theme: 'dark' }, { width: 430, theme: 'light' }] as const) {
  test(`pasted draft expands above an unmoving chip — ${theme} ${width}`, async () => {
    const firstError = errors.length;
    await page.setViewportSize({ width, height: 720 });
    await page.goto(`${base}/src/kb/test/harness.html?hold=1`);
    await expect(page.getByRole('navigation', { name: 'Sections' })).toBeVisible();
    await page.evaluate((theme) => window.__kbFake.services.prefs.getState().set({ theme, motion: 'off', section: 'chats' }), theme);
    const chat = page.getByRole('region', { name: 'Chat', exact: true });
    const composer = chat.getByTestId('composer');
    const draft = composer.getByRole('textbox', { name: 'Message', exact: true });
    const text = Array.from({ length: 50 }, (_, i) => `${i + 1}. Verifiable fixture text about an example.`).join('\n');
    await draft.focus();
    await draft.evaluate((el, value) => {
      const data = new DataTransfer();
      data.setData('text/plain', value);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, text);
    const chip = composer.getByRole('button', { name: /^Show the pasted text/ });
    const putBack = composer.getByRole('button', { name: 'Paste as text', exact: true });
    await expect(chip).toBeVisible();
    await expect(putBack).toBeEnabled();
    await page.evaluate(() => document.fonts.ready);
    const before = await Promise.all([composer.boundingBox(), chip.boundingBox(), putBack.boundingBox()]);
    await snapshot(`paste-closed-${theme}-${width}`);
    await chip.click();
    const panel = page.getByRole('dialog', { name: 'Pasted text', exact: true });
    const reading = panel.getByRole('region', { name: 'Pasted text content' });
    await expect(panel).toBeVisible();
    await expect(chip).toHaveAttribute('aria-expanded', 'true');
    expect(await reading.textContent()).toBe(text);
    const box = (await panel.boundingBox())!;
    const [frame] = before;
    expect(await Promise.all([composer.boundingBox(), chip.boundingBox(), putBack.boundingBox()])).toEqual(before);
    expect(Math.abs(box.x - frame!.x)).toBeLessThan(2);
    expect(Math.abs(box.width - frame!.width)).toBeLessThan(2);
    expect(box.y + box.height).toBeLessThanOrEqual(frame!.y);
    expect(await reading.evaluate((el) => el.scrollHeight > el.clientHeight && el.scrollWidth === el.clientWidth)).toBe(true);
    const wiki = panel.getByRole('checkbox', { name: 'In wiki' });
    const wasChecked = await wiki.isChecked();
    await wiki.click();
    await expect(wiki).toBeChecked({ checked: !wasChecked });
    await reading.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await expect(panel.getByRole('button', { name: 'Paste as text' })).toBeInViewport();
    await snapshot(`paste-open-${theme}-${width}`);
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(chip).toBeFocused();
    await chip.click();
    await panel.getByRole('button', { name: 'Paste as text' }).click();
    await expect(chip).toHaveCount(0);
    await expect.poll(() => draft.evaluate((el) => el.textContent)).toBe(text);
    expect(errors.slice(firstError)).toEqual([]);
  });
}
