import { expect, test } from '@playwright/test';
import { openRenderer, rendererServer } from './tools-files041/renderer';

let server: Awaited<ReturnType<typeof rendererServer>>;
test.beforeAll(async () => { server = await rendererServer(); });
test.afterAll(async () => { await server?.close(); });

test('section navigation shows one ruled newspaper heading and keeps the header action available', async ({ page }) => {
  await openRenderer(page, server.url, 1180, 'light');
  const sections = page.getByRole('navigation', { name: 'Sections' });
  for (const [section, action] of [['Materials', 'Add material'], ['Chats', 'New chat']]) {
    await sections.getByRole('button', { name: section, exact: true }).click();
    const panel = page.getByRole('region', { name: section, exact: true });
    const heading = panel.getByRole('heading', { name: section, exact: true, level: 2 });
    await expect(heading).toBeVisible();
    await expect(heading).toHaveCSS('font-family', /SKAZ Oswald/);
    await expect(heading).toHaveCSS('font-size', '34px');
    await expect(heading).toHaveCSS('font-weight', '600');
    await expect(heading).toHaveCSS('border-bottom-width', '2px');
    await expect(heading).toHaveCSS('text-transform', 'uppercase');
    await expect(panel.getByRole('button', { name: action, exact: true })).toBeVisible();
    expect(await heading.evaluate(async (el) => (await document.fonts.load('600 34px "SKAZ Oswald"', el.textContent ?? '')).length)).toBeGreaterThan(0);
  }
});

test('section heading motion respects the input method, motion preference and system setting', async ({ page }) => {
  await openRenderer(page, server.url, 1180, 'light');
  const sections = page.getByRole('navigation', { name: 'Sections' });
  // Read the browser's actual heading animation on the first frame after navigation.
  await page.evaluate(() => {
    document.addEventListener('click', () => {
      requestAnimationFrame(() => {
        const heading = document.querySelector('#kb-side h2');
        const animation = heading?.getAnimations()[0];
        const effect = animation?.effect;
        const frames = effect && Object.prototype.isPrototypeOf.call(KeyframeEffect.prototype, effect)
          ? KeyframeEffect.prototype.getKeyframes.call(effect) : [];
        document.body.dataset.headingMotion = JSON.stringify({
          duration: effect?.getTiming().duration ?? 0,
          moves: frames.some(frame => typeof frame.transform === 'string' && frame.transform.includes('translateY')),
        });
      });
    }, true);
  });
  const cases = [
    { section: 'Materials', motion: 'full', reduced: false, key: false, duration: 260, moves: true },
    { section: 'Wiki', motion: 'calm', reduced: false, key: false, duration: 180, moves: false },
    { section: 'Chats', motion: 'off', reduced: false, key: false, duration: 0, moves: false },
    { section: 'Materials', motion: 'full', reduced: true, key: false, duration: 0, moves: false },
    { section: 'Wiki', motion: 'full', reduced: false, key: true, duration: 0, moves: false },
  ];
  for (const { section, motion, reduced, key, duration, moves } of cases) {
    await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
    await page.evaluate(level => {
      document.documentElement.dataset.motion = level;
      delete document.body.dataset.headingMotion;
    }, motion);
    const button = sections.getByRole('button', { name: section, exact: true });
    if (key) { await button.press('Enter'); } else { await button.click(); }
    await expect(page.getByRole('heading', { name: section, exact: true, level: 2 })).toBeVisible();
    await expect(page.locator('body')).toHaveAttribute('data-heading-motion', JSON.stringify({ duration, moves }));
  }
});

test('Wiki language filters, selects and dismisses inside Settings with its original focus', async ({ page }) => {
  await openRenderer(page, server.url, 1180, 'light');
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: /^Settings/ }).click();
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await settings.getByRole('button', { name: 'Wiki', exact: true }).click();
  const language = settings.getByRole('combobox', { name: 'Wiki language' });
  await language.press('Enter');
  const search = page.getByRole('combobox', { name: 'Search Wiki language' });
  await expect(search).toBeFocused();
  await search.fill('ital');
  await expect(page.getByRole('option')).toHaveCount(1);
  await search.press('Enter');
  await expect(language).toHaveText('Italian');
  await expect(language).toBeFocused();
  await language.click();
  await expect(page.getByRole('group', { name: 'Recent' }).getByRole('option', { name: 'Italian' })).toBeVisible();
  await search.press('Escape');
  await expect(language).toBeFocused();
  await expect(settings).toBeVisible();
});

test('chat selection and opening a cited document keep the contact shadow below both sheets', async ({ page }) => {
  for (const theme of ['light', 'dark'] as const) {
    await openRenderer(page, server.url, 1440, theme);
    const chats = page.getByRole('region', { name: 'Chats', exact: true });
    const row = chats.getByRole('button', { name: /Why is there a logarithm/ });
    await chats.getByRole('button', { name: /What did I miss/ }).click();
    await row.click();
    await expect(row).toHaveAttribute('aria-current', 'page');
    const shadow = /0px 1px 0px 0px, .* 0px 10px 12px -10px$/;
    const chat = page.getByRole('region', { name: 'Chat', exact: true });
    await expect(chat).toHaveCSS('box-shadow', shadow);
    await page.getByRole('article', { name: 'Answer' }).getByRole('button', { name: 'Source 1: Lecture 5' }).first().click();
    await page.getByRole('dialog', { name: 'Lecture 5' }).getByRole('button', { name: /^Open at fragment/ }).click();
    const reader = page.getByRole('complementary', { name: 'Document' });
    await expect(reader).toHaveCSS('box-shadow', shadow);
    await reader.getByRole('button', { name: 'Close document' }).click();
    await expect(reader).toHaveCount(0);
    await page.setViewportSize({ width: 1440, height: 360 });
    const list = chats.locator('.kb-side__scroll');
    await list.hover();
    await page.mouse.wheel(0, 340);
    await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await expect(row).toHaveAttribute('aria-current', 'page');
    await expect(chat).toHaveCSS('box-shadow', shadow);
  }
});

test('chat tabs keep keyboard focus through their menu, close, reopen and new draft', async ({ page }) => {
  await openRenderer(page, server.url, 1180, 'light');
  const side = page.getByRole('region', { name: 'Chats', exact: true });
  const center = page.getByRole('region', { name: 'Chat', exact: true });
  const list = center.getByRole('tablist', { name: 'Open chats' });
  for (const name of [/Why is there a logarithm/, /Transformer paper review/, /Seminar questions/]) {
    await side.getByRole('button', { name }).click();
  }
  const first = list.getByRole('tab', { name: /Why is there a logarithm/ });
  await first.press('Shift+F10');
  const menu = page.getByRole('menu', { name: /Tab:/ });
  await expect(menu.getByRole('menuitem', { name: 'Close tabs to the left' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(first).toBeFocused();
  await first.press('Delete');
  await expect(list.getByRole('tab')).toHaveCount(2);
  const middle = list.getByRole('tab', { name: /Transformer paper review/ });
  await expect(middle).toBeFocused();
  await middle.press('Backspace');
  await expect(list.getByRole('tab')).toHaveCount(1);
  const last = list.getByRole('tab', { name: /Seminar questions/ });
  await expect(last).toBeFocused();
  await last.press('Shift+F10');
  await menu.getByRole('menuitem', { name: 'Reopen closed tab' }).click();
  await expect(middle).toBeFocused();
  await expect(list.getByRole('tab').first()).toHaveText('Transformer paper review');
  await center.getByRole('button', { name: 'New chat', exact: true }).click();
  await expect(center.getByRole('textbox', { name: 'Message' })).toBeFocused();
  await expect(list.getByRole('tab', { name: 'New chat' })).toHaveAttribute('aria-selected', 'true');
});

test('keyboard tab navigation interrupts a pointer transition immediately', async ({ page }) => {
  await openRenderer(page, server.url, 1180, 'light');
  const side = page.getByRole('region', { name: 'Chats', exact: true });
  for (const name of [/Why is there a logarithm/, /Transformer paper review/]) {
    await side.getByRole('button', { name }).click();
  }
  const track = page.getByRole('tablist', { name: 'Open chats' });
  await track.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished.catch(() => {}))));
  const left = track.getByRole('tab', { name: /Why is there a logarithm/ });
  await left.click();
  const activeEffects = () => track.evaluate(el => el.getAnimations({ subtree: true }).filter(a => a.playState === 'running').length);
  expect(await activeEffects()).toBeGreaterThan(0);
  await page.keyboard.press('ArrowRight');
  await expect(track.getByRole('tab', { name: /Transformer paper review/ })).toBeFocused();
  expect(await activeEffects()).toBe(0);
});

test('closing a range fades its tabs together before the remaining tabs move', async ({ page }) => {
  await openRenderer(page, server.url, 1440, 'light');
  const side = page.getByRole('region', { name: 'Chats', exact: true });
  for (const name of [/Why is there a logarithm/, /Transformer paper review/, /Seminar questions/, /What did I miss/]) {
    await side.getByRole('button', { name }).click();
  }
  const track = page.getByRole('tablist', { name: 'Open chats' });
  await track.getByRole('tab', { name: /Seminar questions/ }).click({ button: 'right' });
  const command = page.getByRole('menuitem', { name: 'Close tabs to the left' });
  await command.evaluate(el => el.addEventListener('click', () => requestAnimationFrame(() => {
    const list = document.querySelector('[role=tablist][aria-label="Open chats"]');
    const timings = (selector: string) => Array.from(list?.querySelectorAll(selector) ?? []).flatMap(item =>
      item.getAnimations().map(anim => {
        const timing = anim.effect?.getTiming();
        return [timing?.duration, timing?.delay];
      }));
    document.body.dataset.tabRange = JSON.stringify({
      exiting: timings('[data-chat-id][inert]'), moving: timings('[data-chat-id]:not([inert])'),
    });
  }), { once: true }));
  await command.click();
  await expect(track.getByRole('tab')).toHaveCount(2);
  await expect(page.locator('body')).toHaveAttribute('data-tab-range', JSON.stringify({
    exiting: [[140, 0], [140, 0]], moving: [[325, 140], [325, 140]],
  }));
});

test('turning motion off during a tab switch settles the conversation and the tab together', async ({ page }) => {
  await openRenderer(page, server.url, 1180, 'light');
  const chats = page.getByRole('region', { name: 'Chats', exact: true });
  for (const name of [/Why is there a logarithm/, /Transformer paper review/]) {
    await chats.getByRole('button', { name }).click();
  }
  const first = page.getByRole('tab', { name: /Why is there a logarithm/ });
  await first.click();
  const log = page.getByRole('log', { name: 'Conversation' });
  const counts = await log.evaluate(async thread => {
    const active = () => thread.getAnimations().filter(a => a.playState === 'running').length;
    const before = active();
    document.documentElement.dataset.motion = 'off';
    await new Promise(requestAnimationFrame);
    return {
      before, after: active(),
      tabs: document.querySelector('[role=tablist][aria-label="Open chats"]')?.getAnimations({ subtree: true }).length,
    };
  });
  expect(counts.before).toBeGreaterThan(0);
  expect(counts.after).toBe(0);
  expect(counts.tabs).toBe(0);
});

test('the 820 px tab strip shrinks before offering its overflow menu', async ({ page }) => {
  await openRenderer(page, server.url, 820, 'light');
  const chats = page.getByRole('region', { name: 'Chats', exact: true });
  const track = page.getByRole('tablist', { name: 'Open chats' });
  for (const name of [/Why is there a logarithm/, /Transformer paper review/]) {
    await chats.getByRole('button', { name }).click();
  }
  await expect(track.getByRole('tab')).toHaveCount(2);
  const overflow = page.getByRole('button', { name: 'Open tabs' });
  await expect(overflow).toHaveCount(0, { timeout: 1000 });
  for (const name of [/Exam preparation/, /Seminar questions/, /What did I miss/]) {
    await chats.getByRole('button', { name }).click();
  }
  await expect(overflow).toHaveText('5');
  await overflow.press('Enter');
  await expect(page.getByRole('menu', { name: 'Open tabs' }).getByRole('menuitem')).toHaveCount(5);
});

test('tab menu rests after a right-click, shows keyboard focus, and dims unavailable commands', async ({ page }) => {
  for (const theme of ['light', 'dark'] as const) {
    await openRenderer(page, server.url, 820, theme);
    const side = page.getByRole('region', { name: 'Chats', exact: true });
    await side.getByRole('button', { name: /Why is there a logarithm/ }).click();
    const tab = page.getByRole('tab', { name: /Why is there a logarithm/ });
    const menu = page.getByRole('menu', { name: /Tab:/ });
    await tab.click({ button: 'right' });
    await page.mouse.move(8, 850);
    await expect(menu.locator('.kb-glide')).toHaveCSS('opacity', '0');
    await page.keyboard.press('Escape');
    await expect(tab).toBeFocused();
    await page.keyboard.press('Shift+F10');
    const close = menu.getByRole('menuitem', { name: 'Close tab', exact: true });
    await expect(close).toBeFocused();
    await expect(close.getByText('Delete', { exact: true })).toBeVisible();
    await expect(menu.locator('.kb-glide')).toHaveCSS('opacity', '1');
    for (const name of ['Close tabs to the left', 'Reopen closed tab']) {
      const command = menu.getByRole('menuitem', { name, exact: true });
      await expect(command).toBeDisabled();
      await expect(command).toHaveCSS('opacity', '0.55');
      await expect(command).toHaveCSS('color', theme === 'light' ? 'rgb(100, 101, 101)' : 'rgb(167, 167, 165)');
    }
    await page.keyboard.press('ArrowDown');
    const next = menu.getByRole('menuitem', { name: 'Close all tabs', exact: true });
    await expect(next).toBeFocused();
    const settled = await next.evaluate(row => {
      const mark = row.closest('[role=menu]')?.querySelector('.kb-glide');
      return !!mark && !mark.getAnimations().length
        && Math.abs(mark.getBoundingClientRect().y - row.getBoundingClientRect().y) < 1;
    });
    expect(settled, 'the visible keyboard highlight is already on the focused command').toBe(true);
    await page.keyboard.press('Escape');
    await expect(tab).toBeFocused();
  }
});
