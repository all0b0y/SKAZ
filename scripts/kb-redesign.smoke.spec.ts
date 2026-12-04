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
