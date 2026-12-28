import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const reference = [
  process.env.SKAZ_MOCKUP_SRC && path.resolve(process.env.SKAZ_MOCKUP_SRC, '../..'),
  path.resolve(__dirname, '../../skaz-chat-results/r052-paper'),
  path.resolve(__dirname, '../../../../skaz-chat-results/r052-paper'),
].map(root => root && path.join(root, 'skaz-052-paper.html')).find(file => file && fs.existsSync(file));
export const baseline = path.join(__dirname, 'baseline');
export const sizes = [820, 1440] as const;
export const themes = ['light', 'dark'] as const;
export type Theme = typeof themes[number];

export async function openMock(page: Page, surface: 'tools' | 'chat', theme: Theme, animate = false) {
  if (!reference) { throw new Error('Missing r052 HTML. Set SKAZ_MOCKUP_SRC to r052-paper/src/js.'); }
  const url = pathToFileURL(reference);
  const state = surface === 'tools' ? 's=settings&sec=skills' : 's=chats&c=c-spacing';
  url.hash = state + '&theme=' + theme + (animate ? '' : '&shot=1');
  // Hash-only navigation leaves the previous overlay mounted.
  if (page.url() !== 'about:blank') { await page.goto('about:blank'); }
  // The default preset in the renderer is Milk. Pick it using r052's own
  // Appearance control, then navigate within the same document.
  const appearance = new URL(url);
  appearance.hash = 's=settings&sec=look&theme=' + theme + (animate ? '' : '&shot=1');
  await page.goto(appearance.href);
  await page.getByRole('radio', { name: 'Milk', exact: true }).click();
  await page.goto(url.href);
  await expect(page.locator('html')).toHaveAttribute('data-base', 'milk');
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await page.evaluate(() => document.fonts.ready);
  if (animate) { await settleSurface(page.getByRole('tab', { name: /^Skills/ })); }
}

// CSS entrances can still be in progress during a screenshot in shot mode.
// Wait for the actual end position without disabling any transitions under test.
async function settleSurface(target: Locator) {
  await target.evaluate(async el => {
    for (let node: Element | null = el; node; node = node.parentElement) {
      await Promise.allSettled(node.getAnimations().map(item => item.finished));
    }
  });
}

// Sample real pixels straddling the lower-left corner, including the surrounding surface.
// Subtract a second capture with only the target's shadow suppressed to remove backdrop content.
export async function shadow(page: Page, target: Locator) {
  await settleSurface(target);
  const box = await target.boundingBox();
  if (!box) { throw new Error('Shadow target has no rendered bounds'); }
  const clip = { x: Math.round(box.x) - 12, y: Math.round(box.y + box.height) - 10, width: 64, height: 38 };
  // Raster the actual edge on its own layer in both documents. Otherwise
  // Chromium's tile boundaries change the antialiasing of squircle corners.
  const previous = await target.evaluate(el => {
    const saved = el.style.cssText;
    el.style.willChange = 'transform';
    return saved;
  });
  let raw: Buffer;
  let off: Buffer;
  try {
    raw = await page.screenshot({ clip });
    await target.evaluate(el => el.style.setProperty('box-shadow', 'none', 'important'));
    off = await page.screenshot({ clip });
  }
  finally { await target.evaluate((el, style) => { el.style.cssText = style; }, previous); }
  const encoded = await page.evaluate(async ([before, after]) => {
    const samples = [];
    for (const data of [before, after]) {
      const img = new Image();
      img.src = 'data:image/png;base64,' + data;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const ctx = c.getContext('2d');
      if (!ctx) { throw new Error('Missing 2D canvas context'); }
      ctx.drawImage(img, 0, 0);
      samples.push({ c, ctx, pixels: ctx.getImageData(0, 0, c.width, c.height) });
    }
    const [a, b] = samples;
    if (!a || !b) { throw new Error('Expected two shadow captures'); }
    for (let i = 0; i < a.pixels.data.length; i++) {
      if (i % 4 !== 3) { a.pixels.data[i] = Math.abs((a.pixels.data[i] ?? Number.NaN) - (b.pixels.data[i] ?? Number.NaN)); }
    }
    a.ctx.putImageData(a.pixels, 0, 0);
    const encoded = a.c.toDataURL().split(',')[1];
    if (encoded === undefined) { throw new Error('Expected canvas image data'); }
    return encoded;
  }, [raw.toString('base64'), off.toString('base64')] as const);
  return { raw, delta: Buffer.from(encoded, 'base64') };
}

// Check the real dialog first. The r052 settings and chat dialogs are both
// 440px wide but hold different content. Give short dialogs the same minimum
// height as Add MCP during the edge probe only: Chromium paints the corner
// across a different tile boundary in a short dialog. Keep the original
// 64×38 capture on a neutral ground, including every pixel of the ink edge.
export async function dialogShadow(page: Page, target: Locator, removed = false) {
  await settleSurface(target);
  const dark = await page.locator('html').getAttribute('data-theme') === 'dark';
  const live = await target.evaluate(el => {
    const scrim = el.closest('.scrim');
    const style = getComputedStyle(el);
    const edge = document.createElement('div');
    edge.style.boxShadow = '0 0 0 1.5px color-mix(in oklab, ' + style.color + ' 82%, transparent)';
    document.body.append(edge);
    const expected = getComputedStyle(edge).boxShadow;
    edge.remove();
    const box = el.getBoundingClientRect();
    return {
      backdrop: scrim ? getComputedStyle(scrim).backgroundColor : getComputedStyle(el, '::backdrop').backgroundColor,
      width: box.width, height: box.height, available: innerHeight,
      paper: style.backgroundColor, ink: style.color, radius: style.borderRadius,
      squircle: CSS.supports('corner-shape', 'squircle'),
      shadow: style.boxShadow, expected,
    };
  });
  expect(live.width).toBe(440);
  expect(live.height).toBeGreaterThan(0);
  expect(live.height).toBeLessThanOrEqual(live.available);
  expect(live.radius).toBe(live.squircle ? '31px' : '20px');
  expect(live.paper).toBe(dark ? 'rgb(31, 31, 28)' : 'rgb(253, 252, 250)');
  expect(live.ink).toBe(dark ? 'rgb(230, 226, 217)' : 'rgb(43, 42, 38)');
  expect(live.backdrop).toBe(dark ? 'rgba(0, 0, 0, 0.62)' : 'rgba(10, 10, 10, 0.26)');
  expect(live.expected).not.toBe('none');
  expect(live.shadow).toEqual(removed ? 'none' : live.expected);
  const ground = await page.addStyleTag({
    content: 'dialog::backdrop, .scrim { background: rgb(192, 192, 192) !important; }'
      + '.scrim > .dialog, dialog.kb-filetool-dialog { min-height: 310px !important; }',
  });
  try { return await shadow(page, target); }
  finally { await ground.evaluate((el: Element) => { el.remove(); }); }
}

export function saveReference(name: string, sample: Awaited<ReturnType<typeof shadow>>) {
  fs.mkdirSync(baseline, { recursive: true });
  fs.writeFileSync(path.join(baseline, name + '.png'), sample.delta);
  fs.writeFileSync(path.join(baseline, name + '-raw.png'), sample.raw);
}

export async function compare(page: Page, name: string, actual: Buffer, output?: string) {
  const wanted = fs.readFileSync(path.join(baseline, name + '.png'));
  // Decode both in the same renderer. PNG compression/metadata can differ between captures.
  const mismatch = await page.evaluate(async ([a, b]) => {
    const samples = [];
    for (const data of [a, b]) {
      const image = new Image(); image.src = 'data:image/png;base64,' + data; await image.decode();
      const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) { throw new Error('Missing 2D canvas context'); }
      ctx.drawImage(image, 0, 0);
      samples.push({ canvas, ctx, rgba: ctx.getImageData(0, 0, image.width, image.height) });
    }
    const [x, y] = samples;
    if (!x || !y) { throw new Error('Expected two comparison images'); }
    let count = 0;
    for (let i = 0; i < x.rgba.data.length; i += 4) {
      const channels = [0, 1, 2].filter(k => Math.abs((x.rgba.data[i + k] ?? Number.NaN) - (y.rgba.data[i + k] ?? Number.NaN)) > 3);
      count += channels.length;
      if (channels.length) { x.rgba.data.set([255, 40, 40, 255], i); }
    }
    x.ctx.putImageData(x.rgba, 0, 0);
    const diff = x.canvas.toDataURL().split(',')[1];
    if (diff === undefined) { throw new Error('Expected canvas image data'); }
    return { count, diff };
  }, [actual.toString('base64'), wanted.toString('base64')] as const);
  if (output) { fs.writeFileSync(output, Buffer.from(mismatch.diff, 'base64')); }
  return mismatch.count;
}

export async function visibleAndFits(target: Locator) {
  await expect(target).toBeVisible();
  expect(await target.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
}
