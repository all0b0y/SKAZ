import { expect, test } from '@playwright/test';
import type { HarnessHandle } from '../frontend/src/kb/test/harness';
import { openRenderer, rendererServer } from './tools-files041/renderer';

declare const window: Window & { __kbFake: HarnessHandle };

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
    const card = page.getByRole('link', { name: 'Source 1: Lecture 5, 44:00' });
    await expect(card).toBeFocused();
    await card.press('Enter');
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

test('only a new recorded event travels to the bell when its six seconds expire', async ({ page }) => {
  await openRenderer(page, server.url, 1180, 'light');
  const bell = page.getByRole('button', { name: 'Notifications, 5 unread' });
  await expect(bell).toBeVisible();
  const scenarios = ['local', 'full', 'calm', 'off', 'system-reduced'] as const;
  let unread = 5;
  for (const scenario of scenarios) {
    const recorded = scenario !== 'local';
    const setting = scenario === 'calm' || scenario === 'off' ? scenario : 'full';
    await page.emulateMedia({ reducedMotion: scenario === 'system-reduced' ? 'reduce' : 'no-preference' });
    await page.evaluate(motion => window.__kbFake.services.prefs.getState().set({ motion }), setting);
    if (recorded) { unread++; }
    const title = recorded ? 'A source update was saved' : 'The local edit was saved';
    await page.evaluate(async ({ recorded, title }) => {
      const { world, services } = window.__kbFake;
      if (!recorded) {
        services.ui.getState().showToast({ text: title });
        return;
      }
      const sample = world.notifications[0];
      if (!sample) { throw new Error('Missing fixture notification'); }
      world.notifications.push({ ...sample, id: 'r042-source-update-' + world.notificationSeq, seq: ++world.notificationSeq, title,
        kind: 'material_ready', requires_action: false, actions: [], subject: null });
      await services.notifications.getState().refresh();
    }, { recorded, title });
    const text = page.getByText(title, { exact: true });
    const toast = page.getByRole('status').filter({ has: text });
    await expect(toast).toBeVisible();
    await expect(page.getByRole('button', { name: `Notifications, ${unread} unread` })).toBeVisible();
    // Observe the last frames in the live renderer. Browser geometry includes transforms.
    const delta = await toast.evaluate(async el => {
      await new Promise(resolve => { setTimeout(resolve, 750); });
      const origin = el.getBoundingClientRect();
      let top = origin.top, left = origin.left, opacity = 1;
      while (el.isConnected) {
        const rect = el.getBoundingClientRect();
        top = Math.min(top, rect.top);
        left = Math.min(left, rect.left);
        opacity = Math.min(opacity, Number(getComputedStyle(el).opacity));
        await new Promise(requestAnimationFrame);
      }
      return { x: left - origin.left, y: top - origin.top, opacity };
    });
    if (scenario === 'full') {
      expect(delta.y).toBeLessThan(-100);
    } else {
      expect(Math.abs(delta.y)).toBeLessThan(1);
      expect(Math.abs(delta.x)).toBeLessThan(1);
      if (scenario === 'off' || scenario === 'system-reduced') { expect(delta.opacity).toBe(1); }
    }
    await expect(page.getByRole('button', { name: `Notifications, ${unread} unread` })).toBeVisible();
  }
});

test('event and Undo toasts keep 320 CSS pixels of content beside the rail', async ({ page }) => {
  for (const width of [1440, 820]) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openRenderer(page, server.url, width, 'light');
    for (const hasAction of [false, true]) {
      await page.evaluate(action => {
        window.__kbFake.services.ui.getState().showToast({
          text: 'Local edit saved', action: action ? { label: 'Undo', run: () => {} } : undefined,
        });
      }, hasAction);
      const toast = page.getByRole('status').filter({ hasText: 'Local edit saved' });
      await expect(toast).toBeVisible();
      const bounds = await toast.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const css = getComputedStyle(el);
        const left = Number.parseFloat(css.paddingLeft), right = Number.parseFloat(css.paddingRight);
        const border = Number.parseFloat(css.borderLeftWidth) + Number.parseFloat(css.borderRightWidth);
        return { x: rect.x, outer: rect.width, content: rect.width - left - right - border, left, right, border };
      });
      expect(bounds).toEqual({ x: 64, outer: 340, content: 320, left: 12, right: 8, border: 0 });
      await toast.getByRole('button', { name: 'Dismiss' }).click();
    }
  }
});

test('the time left for a toast action uses the bottom edge or a numeric countdown', async ({ page }) => {
  await openRenderer(page, server.url, 820, 'dark');
  for (const setting of ['calm', 'full', 'off', 'system-reduced'] as const) {
    await page.emulateMedia({ reducedMotion: setting === 'system-reduced' ? 'reduce' : 'no-preference' });
    await page.evaluate(motion => window.__kbFake.services.prefs.getState().set({ motion }), setting === 'system-reduced' ? 'full' : setting);
    for (const action of ['Details', 'Undo']) {
      await page.evaluate(label => window.__kbFake.services.ui.getState().showToast({
        text: 'Source update', action: { label, run: () => {} },
      }), action);
      const toast = page.getByRole('status').filter({ has: page.getByRole('button', { name: action }) });
      await expect(toast).toBeVisible();
      const line = toast.locator('.kb-toast__fuse');
      if (setting === 'off' || setting === 'system-reduced') {
        await expect(line).toHaveCount(0);
        await expect(toast.getByText(/^· [1-6] s$/)).toBeVisible();
      } else {
        const bounds = await line.evaluate(element => {
          const card = element.closest('[role="status"]')!.getBoundingClientRect();
          const rect = element.getBoundingClientRect();
          // clientWidth is the line's whole track even after some time has elapsed.
          return { left: rect.left - card.left, bottom: card.bottom - rect.bottom,
            width: element.clientWidth, cardWidth: card.width, height: rect.height };
        });
        expect(bounds).toEqual({ left: 0, bottom: 0, width: 340, cardWidth: 340, height: 2 });
      }
      await toast.getByRole('button', { name: 'Dismiss' }).click();
      await expect(toast).toHaveCount(0);
    }
  }
});

test('follow-up chips match the field width, keep long text reachable, and let an empty Enter send exactly one', async ({ page }) => {
  await openRenderer(page, server.url, 820, 'dark');
  const side = page.getByRole('region', { name: 'Chats', exact: true });
  await side.getByRole('button', { name: /Why is there a logarithm/ }).click();
  const field = page.getByRole('textbox', { name: 'Message' });
  await field.fill('Start a held fixture answer');
  await field.press('Enter');
  const queue = page.getByRole('region', { name: 'Chat follow-ups' });
  await expect(page.getByRole('button', { name: 'Stop the answer' })).toBeVisible();
  for (const text of ['Show how the loss changes when confidence doubles.', 'Compare the curves for two classes.', 'Explain the minimum on the graph.']) {
    await field.fill(text);
    await field.press('Enter');
  }
  const first = queue.getByRole('button', { name: /^Queued 1 of 3:/ });
  await expect(first).toHaveCSS('height', '26px');
  await expect(first).toHaveCSS('max-width', '220px');
  expect((await queue.boundingBox())!.width).toBe((await page.getByTestId('composer').boundingBox())!.width);
  const list = queue.getByRole('list');
  expect(await list.evaluate(el => el.scrollWidth > el.clientWidth && getComputedStyle(el).overflowX === 'auto')).toBe(true);
  await expect(list).toHaveCSS('mask-image', /linear-gradient/);
  await first.press('Enter');
  const menu = page.getByRole('menu', { name: 'Queued message' });
  await expect(menu.getByText('Show how the loss changes when confidence doubles.')).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Send — after Stop' })).toBeDisabled();
  await expect(menu.getByRole('menuitem', { name: 'Send — after Stop' })).toHaveCSS('opacity', '0.55');
  const muted = await menu.getByRole('menuitem', { name: 'Send — after Stop' }).evaluate(el => getComputedStyle(el).color);
  await expect(menu.getByRole('menuitem', { name: 'Remove' }).locator('.kb-icon')).toHaveCSS('color', muted);
  await page.keyboard.press('Escape');
  await expect(first).toBeFocused();
  await field.press('Enter');
  const nudge = queue.getByText(/the answer isn’t interrupted/);
  await expect(nudge).toBeVisible();
  expect(await nudge.evaluate(el => {
    const text = document.createRange();
    text.selectNodeContents(el);
    return text.getClientRects().length;
  })).toBe(1);
  await page.getByRole('button', { name: 'Stop the answer' }).click();
  await expect(queue.getByText('Not sent · Enter sends 1')).toBeVisible();
  await field.press('Enter');
  await expect(queue.getByRole('button', { name: /^Queued 1 of 2: Compare/ })).toBeVisible();
  await expect(page.getByRole('log').getByText('Show how the loss changes when confidence doubles.', { exact: true })).toBeVisible();
});

test('sending a follow-up by pointer lifts the chip only at full motion', async ({ page }) => {
  for (const setting of ['full', 'calm', 'off', 'system-reduced', 'keyboard'] as const) {
    await page.emulateMedia({ reducedMotion: setting === 'system-reduced' ? 'reduce' : 'no-preference' });
    await openRenderer(page, server.url, 1180, 'light');
    await page.evaluate(motion => window.__kbFake.services.prefs.getState().set({ motion }),
      setting === 'calm' || setting === 'off' ? setting : 'full');
    await page.getByRole('region', { name: 'Chats', exact: true }).getByRole('button', { name: /Why is there a logarithm/ }).click();
    const field = page.getByRole('textbox', { name: 'Message' });
    await field.fill('Begin the held turn');
    await field.press('Enter');
    const stop = page.getByRole('button', { name: 'Stop the answer' });
    await expect(stop).toBeVisible();
    await field.fill('Follow-up for the lecture');
    await field.press('Enter');
    const chip = page.getByRole('button', { name: 'Queued 1 of 1: Follow-up for the lecture' });
    await expect(chip).toBeVisible();
    const indicator = chip.locator('.kb-followups__wait');
    const activity = await indicator.evaluate(el => {
      const style = getComputedStyle(el, '::before');
      return { animation: style.animationName, duration: style.animationDuration,
        size: [el.clientWidth, el.clientHeight] };
    });
    expect(activity.size).toEqual([12, 4]);
    if (setting === 'full' || setting === 'keyboard') {
      expect(activity.animation).toBe('kb-followup-wait');
      expect(activity.duration).toBe('1.2s');
    } else { expect(activity.animation).toBe('none'); }
    const restingBorder = await chip.evaluate(el => getComputedStyle(el).borderTopColor);
    await field.press('Enter');
    const nudge = page.getByText('Enter sends after Stop · the answer isn’t interrupted');
    await expect(nudge).toBeVisible();
    if (setting === 'off' || setting === 'system-reduced') {
      await expect(chip).not.toHaveCSS('border-top-color', restingBorder);
    } else {
      await chip.evaluate(async el => {
        const flash = el.getAnimations({ subtree: true }).find(a => 'animationName' in a && a.animationName === 'kb-followup-flash');
        if (flash) { await flash.finished; }
      });
      expect(await chip.evaluate(el => getComputedStyle(el).borderTopColor)).toBe(restingBorder);
      await expect(nudge).toBeVisible();
    }
    await stop.click();
    await expect(page.getByText('Not sent · Enter sends 1')).toBeVisible();
    await page.evaluate(() => {
      const observer = new MutationObserver(() => {
        const ghost = document.querySelector('.kb-followups__flight');
        const animation = ghost?.getAnimations()[0];
        if (!animation?.effect) { return; }
        const frames = KeyframeEffect.prototype.getKeyframes.call(animation.effect);
        document.body.dataset.chipFeedback = JSON.stringify({
          duration: animation.effect.getTiming().duration, spatial: frames.some(f => typeof f.transform === 'string' && f.transform.includes('-28px')),
          hidden: ghost?.getAttribute('aria-hidden'),
        });
        observer.disconnect();
      });
      observer.observe(document.body, { childList: true });
    });
    if (setting === 'keyboard') { await field.press('Enter'); }
    else {
      await chip.click();
      await page.getByRole('menuitem', { name: 'Send now' }).click();
    }
    await expect(chip).toHaveCount(0);
    const feedback = await page.locator('body').getAttribute('data-chip-feedback');
    if (setting === 'full' || setting === 'calm') {
      expect(JSON.parse(feedback ?? 'null')).toEqual({ duration: setting === 'full' ? 240 : 160, spatial: setting === 'full', hidden: 'true' });
    } else { expect(feedback).toBeNull(); }
  }
});

test('batch selection floats below the unchanged Chats header and draws one small check on each picked row', async ({ page }) => {
  await openRenderer(page, server.url, 820, 'light');
  const panel = page.getByRole('region', { name: 'Chats', exact: true });
  const title = panel.getByRole('heading', { name: 'Chats' });
  const before = await title.boundingBox();
  const button = panel.getByRole('button', { name: /Transformer paper review/ });
  await button.click({ modifiers: ['Meta'] });
  const toolbar = panel.getByRole('toolbar', { name: 'Selection actions' });
  await expect(toolbar).toHaveText(/1 selected/);
  const marker = panel.getByRole('row', { selected: true }).locator('.kb-selbox');
  await expect(marker).toHaveCSS('width', '15px');
  await expect(marker.locator('svg')).toHaveCSS('width', '10px');
  await expect(toolbar.getByRole('button', { name: 'Delete' })).toHaveCSS('width', '26px');
  await expect.poll(() => toolbar.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const surface = el.closest('[data-selection-surface]')?.getBoundingClientRect();
    return surface && [rect.height, rect.left - surface.left, surface.right - rect.right, surface.bottom - rect.bottom].map(Math.round);
  })).toEqual([34, 8, 16, 14]);
  expect(await title.boundingBox()).toEqual(before);
  await button.press('Tab');
  await expect(toolbar.getByRole('button', { name: 'Pin' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(toolbar).toHaveCount(0);
  await expect(button).toBeFocused();
});

test('keyboard selection shows its marker immediately even with full motion', async ({ page }) => {
  await openRenderer(page, server.url, 1180, 'light');
  const panel = page.getByRole('region', { name: 'Chats', exact: true });
  const button = panel.getByRole('button', { name: /Transformer paper review/ });
  await button.press('Space');
  const slot = panel.getByRole('row', { selected: true }).locator('[data-sel-box]');
  expect(await slot.evaluate(el => ({
    opacity: getComputedStyle(el).opacity,
    duration: getComputedStyle(el).transitionDuration,
  }))).toEqual({ opacity: '1', duration: '0s' });
  await button.press('Tab');
  await page.keyboard.press('Escape');
  await expect(button).toBeFocused();
});

test('undoing a batch with the pointer fades the toast in place and keeps the feed count', async ({ page }) => {
  await openRenderer(page, server.url, 1180, 'light');
  const panel = page.getByRole('region', { name: 'Chats', exact: true });
  const button = panel.getByRole('button', { name: /Transformer paper review/ });
  await button.click({ modifiers: ['Meta'] });
  await panel.getByRole('toolbar').getByRole('button', { name: 'Delete' }).click();
  const toast = page.getByRole('status').filter({ hasText: '1 chat deleted' });
  await expect(toast).toBeVisible();
  await toast.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished.catch(() => {}))));
  const trace = toast.evaluate(async el => {
    await new Promise(resolve => { el.addEventListener('click', resolve, { once: true }); });
    const first = el.getBoundingClientRect();
    let fade = false, moves = false;
    while (el.isConnected) {
      const current = el.getBoundingClientRect();
      fade ||= Number(getComputedStyle(el).opacity) < .95;
      moves ||= Math.abs(current.x - first.x) > 1 || Math.abs(current.y - first.y) > 1;
      await new Promise(requestAnimationFrame);
    }
    return { fade, moves };
  });
  await toast.getByRole('button', { name: 'Undo' }).click();
  expect(await trace).toEqual({ fade: true, moves: false });
  await expect(button).toBeVisible();
  await expect(page.getByRole('button', { name: 'Notifications, 5 unread' })).toBeVisible();
});

test('replacing another Undo toast exposes only the currently available batch action', async ({ page }) => {
  await openRenderer(page, server.url, 1180, 'light');
  const panel = page.getByRole('region', { name: 'Chats', exact: true });
  const button = panel.getByRole('button', { name: /Transformer paper review/ });
  await button.click({ modifiers: ['Meta'] });
  await page.evaluate(() => window.__kbFake.services.ui.getState().showToast({
    text: 'Previous operation', action: { label: 'Undo', run: () => {} },
  }));
  await expect(page.getByText('Previous operation', { exact: true })).toBeVisible();
  await button.press('Meta+Backspace');
  expect(await page.getByRole('button', { name: 'Undo' }).count()).toBe(1);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(button).toBeVisible();
});

test('ready-agent tiles keep selection inside the grid and open a compact menu for the selected agent', async ({ page }) => {
  await openRenderer(page, server.url, 1180, 'light');
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: /^Settings/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
  await dialog.getByRole('button', { name: 'Models', exact: true }).click();
  const grid = dialog.getByRole('radiogroup', { name: 'Default agent' });
  await expect(grid.getByRole('radio')).toHaveCount(2);
  const claude = grid.getByRole('radio', { name: 'Claude Code' });
  const codex = grid.getByRole('radio', { name: 'Codex' });
  await codex.click();
  await expect(codex).toBeChecked();
  const mark = codex.locator('.kb-agenttile__mark');
  await expect(mark).toHaveCSS('opacity', '1');
  expect(await mark.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const tile = el.parentElement!.getBoundingClientRect();
    return [rect.width, rect.height, tile.right - rect.right, rect.top - tile.top].map(Math.round);
  })).toEqual([18, 18, 8, 8]);
  await codex.press('End');
  await expect(claude).toBeChecked();
  await expect(claude).toBeFocused();
  expect(await grid.evaluate(el => el.getAnimations({ subtree: true }).filter(a => a.playState === 'running').length)).toBe(0);
  await claude.press('Enter');
  const menu = page.getByRole('menu', { name: 'Chat model for Claude Code' });
  await expect(menu).toBeVisible();
  expect(Math.round((await menu.boundingBox())!.width)).toBe(200);
  await expect(menu.getByRole('menuitemradio', { name: 'Opus 5.5' })).toBeChecked();
  await menu.getByRole('menuitemradio', { name: 'Sonnet 5.5' }).click();
  await expect(claude).toContainText('Sonnet 5.5');
  await expect(claude).toBeFocused();
});

test('manual setup keeps the catalog command under its agent identity with copy instructions and action', async ({ page }) => {
  await openRenderer(page, server.url, 820, 'dark');
  await page.evaluate(async () => {
    const { world, services } = window.__kbFake;
    const agent = world.agents.agents.find(a => a.id === 'codex');
    if (!agent) { throw new Error('Missing fixture agent'); }
    Object.assign(agent, { state: 'not_installed', installed: false, signed_in: false, action: 'install' });
    agent.install.manual_command = 'fixture setup';
    await services.agents.getState().refresh();
  });
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: /^Settings/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
  await dialog.getByRole('button', { name: 'Models', exact: true }).click();
  await dialog.getByRole('button', { name: /More agents/ }).press('Enter');
  const group = dialog.getByRole('region', { name: 'Set up more agents' });
  await expect(group).toBeFocused();
  await expect(group.getByText('Copy a command, run it in Terminal, then press Check.')).toBeVisible();
  const agent = group.getByRole('group', { name: 'Codex' });
  const copy = agent.getByRole('button', { name: 'Copy command for Codex' });
  await expect(copy).toBeVisible();
  const text = agent.getByText('fixture setup', { exact: true });
  const command = await text.boundingBox(), label = await agent.getByText('Codex', { exact: true }).boundingBox();
  expect(command!.y).toBeGreaterThan(label!.y);
  expect(Math.abs(command!.x - label!.x)).toBeLessThan(14);
  await expect(agent.getByRole('button', { name: 'Check', exact: true })).toBeVisible();
});

test('agent selection uses the checked tile’s spring only for full pointer motion', async ({ page }) => {
  await openRenderer(page, server.url, 1180, 'light');
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: /^Settings/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
  await dialog.getByRole('button', { name: 'Models', exact: true }).click();
  const grid = dialog.getByRole('radiogroup', { name: 'Default agent' });
  for (const [level, reduced, name] of [
    ['full', false, 'Codex'], ['calm', false, 'Claude Code'], ['off', false, 'Codex'], ['full', true, 'Claude Code'],
  ] as const) {
    await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
    await grid.evaluate((el, level) => {
      document.documentElement.dataset.motion = level;
      el.removeAttribute('data-tile-motion');
      const watch = new MutationObserver(() => {
        watch.disconnect();
        const checked = el.querySelector('[aria-checked="true"]');
        const read = (part: string) => (checked?.querySelector(part)?.getAnimations() ?? []).map(animation => {
          const effect = animation.effect;
          const frames = effect ? KeyframeEffect.prototype.getKeyframes.call(effect) : [];
          return { duration: effect?.getTiming().duration, delay: effect?.getTiming().delay,
            transforms: frames.some(frame => typeof frame.transform === 'string') };
        });
        el.setAttribute('data-tile-motion', JSON.stringify([read('.kb-agenttile__fill'), read('.kb-agenttile__mark')]));
      });
      watch.observe(el, { attributes: true, attributeFilter: ['aria-checked'], subtree: true });
    }, level);
    await grid.getByRole('radio', { name }).click();
    const fill = level === 'off' || reduced ? [] : [{ duration: 160, delay: 0, transforms: false }];
    const mark = level === 'full' && !reduced ? [{ duration: 480, delay: 60, transforms: true }] : [];
    await expect(grid).toHaveAttribute('data-tile-motion', JSON.stringify([fill, mark]));
  }
});

test('the numbered answer and its paper share a scoped highlight and preserve the keyboard reading position', async ({ page }) => {
  await openRenderer(page, server.url, 1440, 'light');
  await page.getByRole('button', { name: /Why is there a logarithm/ }).first().click();
  const answer = page.getByRole('article', { name: 'Answer' });
  const number = answer.getByRole('button', { name: 'Source 1: Lecture 5' }).first();
  const toggle = answer.getByRole('button', { name: 'Sources · 3' });
  await expect(toggle).toHaveText('3 sources');
  await toggle.click();
  const card = page.getByRole('link', { name: 'Source 1: Lecture 5, 44:00' });
  await number.hover();
  await expect(card).toHaveCSS('outline-style', 'solid');
  await card.hover();
  await expect(number).toHaveCSS('background-color', await card.locator('.kb-paper-number').evaluate(e => getComputedStyle(e).backgroundColor));
  await toggle.click();
  await number.press('Enter');
  await expect(card).toBeFocused();
  await expect(page.getByRole('dialog', { name: 'Lecture 5' })).toHaveCount(0);
  expect(await card.evaluate(el => el.closest('article')!.getAnimations({ subtree: true }).filter(a => a.playState === 'running').length)).toBe(0);
  await page.keyboard.press('Enter');
  const passage = page.getByRole('region', { name: 'Transcript' }).locator('[data-seg="3"]');
  await expect(passage).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(number).toBeFocused();
});

test('the Sources mast sits inside the reader gutter and the newspaper margin', async ({page}) => {
  await openRenderer(page, server.url, 1440, 'light');
  await page.getByRole('button', { name: /Why is there a logarithm/ }).first().click();
  await page.getByRole('article', { name: 'Answer' }).getByRole('button', { name: 'Sources · 3' }).click();
  const panel = page.getByRole('complementary', { name: 'Document' });
  await expect(panel.getByRole('heading', { name: 'Sources', exact: true })).toBeVisible();
  await expect.poll(() => panel.evaluate(el => {
    const rect = el.getBoundingClientRect(), mast = el.querySelector('.kb-paper-mast')!.getBoundingClientRect();
    const header = el.querySelector('header')!.getBoundingClientRect();
    return [rect.width, mast.x - rect.x, mast.y - header.bottom].map(Math.round);
  })).toEqual([560, 42, 30]);
});

test('opening Sources beside a single fitted chat tab leaves the tab strip stationary', async ({ page }) => {
  await openRenderer(page, server.url, 1100, 'light');
  await page.getByRole('button', { name: /Why is there a logarithm/ }).first().click();
  await page.getByRole('article', { name: 'Answer' }).getByRole('button', { name: 'Sources · 3' }).click();
  const strip = page.getByRole('tablist', { name: 'Open chats' });
  await expect(strip.getByRole('tab')).toHaveCount(1);
  await expect.poll(() => strip.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
});

test('a late local page image keeps the focused primary passage visible', async ({ page }) => {
  await openRenderer(page, server.url, 820, 'light');
  await page.evaluate(() => {
    const { world, services } = window.__kbFake;
    const pdf = world.materials.find(m => m.id === 'm2')!;
    pdf.origin = { type: 'file', url: null, file_name: 'example.pdf', display_format: 'document' };
    const canvas = document.createElement('canvas');
    canvas.width = 90;
    canvas.height = 400;
    const art = canvas.toDataURL('image/webp');
    const request = services.bridge.request.bind(services.bridge);
    services.bridge.request = async req => {
      if (req.path !== '/kb/materials/m2/display') { return request(req); }
      await new Promise(resolve => { document.addEventListener('show-local-page', resolve, { once: true }); });
      return { ok: true, status: 200, data: { format: 'document', page_count: 31, content:
        '<svg><defs><image id="asset-page" href="' + art + '"/></defs></svg><section data-page="31"><figure data-asset="page"></figure></section>' } };
    };
  });
  await page.getByRole('button', { name: /Why is there a logarithm/ }).first().click();
  await page.getByRole('article', { name: 'Answer' }).getByRole('button', { name: 'Sources · 3' }).click();
  await page.getByRole('link', { name: /Source 3: Textbook/ }).press('Enter');
  const passage = page.getByRole('region', { name: 'Fragments' }).locator('[data-target-key]:focus, mark:focus');
  await expect(passage).toHaveCount(1);
  await page.evaluate(() => document.dispatchEvent(new Event('show-local-page')));
  const image = page.getByRole('img', { name: 'Illustration on page 31' });
  await expect(image).toBeAttached();
  await image.evaluate((el: HTMLImageElement) => el.decode());
  await expect(passage).toBeInViewport();
});
