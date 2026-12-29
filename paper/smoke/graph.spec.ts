import type { Page } from 'playwright';
import { chatTest, expect, test } from './fixture';
import { savedPlaces, showGraph } from './showGraph';
import type { GraphSample } from './showGraph';

test('A4, G5 · Graph sits between Wiki and Explore and opens an empty library', async ({ page }) => {
  const rail = page.locator('[data-rail=wiki] + [data-rail=graph]');
  await expect(rail).toHaveAccessibleName('Graph');
  // Explore draws its own row since r060, so compare the names in the order they are shown.
  await expect(page.getByRole('navigation', { name: 'Sections' }).getByRole('button')).toHaveText([/Materials/, /Wiki/, /Graph/, /Explore/, /Study/]);
  await rail.click();
  await expect(page.locator('.tb-crumb').getByRole('button', { name: 'Graph' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Nothing to connect yet' })).toBeVisible();
  await expect(page.locator('.g54-c > canvas')).toHaveCount(0);
  const cache = await page.evaluate(async () => {
    const request = { method: 'GET', path: '/kb/graph', query: { view: 'compact' } } as const;
    const first = await window.skaz.request(request);
    if (!first.ok || !first.graphTag) {throw new Error('Missing graph validator');}
    const next = await window.skaz.request({ ...request, graphTag: first.graphTag });
    return next.ok && [first.status, next.status, next.data, next.graphTag === first.graphTag];
  });
  expect(cache).toEqual([200, 304, null, true]);
  await page.getByRole('button', { name: 'Add materials', exact: true }).click();
  await expect(page.locator('.dlg-intake')).toBeVisible();
});

const sample: GraphSample = {
  nodes: ['Spacing', 'Review', 'Recall', 'Seminar note', 'Retrieval'].map((title, i) => ({
    title, id: 'pg-' + i, kind: i === 3 ? 'note' : 'concept', hub: false,
    degree: i === 0 ? 3 : i === 1 ? 2 : 1, folder_ids: i < 3 ? ['f1'] : [],
  })),
  edges: [[0, 1], [0, 2], [0, 3], [1, 4]],
};

// Measure the picture itself: how wide everything drawn on the visible canvas is.
async function inkWidth(page: Page) {
  return page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('.g54-c > canvas');
    const ctx = canvas?.getContext('2d');
    if (!canvas?.width || !ctx) {return 0;}
    const { width, height } = canvas;
    const { data } = ctx.getImageData(0, 0, width, height);
    let left = width, right = 0;
    for (let i = 0; i < width * height; i++) {
      const dark = (data[i * 4 + 3] ?? 0) > 60 && Math.min(data[i * 4] ?? 0, data[i * 4 + 1] ?? 0, data[i * 4 + 2] ?? 0) < 120;
      if (dark) {left = Math.min(left, i % width); right = Math.max(right, i % width);}
    }
    return Math.max(0, right - left) * canvas.clientWidth / width;
  });
}

chatTest('G1–G3 · zoom, search, filter, follow connections and return to the graph', async ({ app, page }) => {
  const scale = () => inkWidth(page);
  const library = await showGraph(app, page, sample);
  const calls = () => app.evaluate(() => globalThis.paperGraphCalls);
  const canvas = page.locator('.g54-c > canvas[tabindex="0"]');
  const search = page.getByRole('textbox', { name: 'Find a page' });
  const sheet = page.locator('.kb-aside__sheet');
  const title = sheet.locator('.g54-card h2');
  const pageTitle = page.locator('.wk-page .pg-title');
  const connections = page.locator('.wk-page .pg-actions').getByRole('button', { name: 'Connections' });

  await test.step('G1 · zoom keys and controls, G2 · search retains the chosen zoom', async () => {
    await expect(canvas).toHaveAccessibleName(/5 pages and 4 links/);
    await expect.poll(() => savedPlaces(page, library)).toBe(5);
    await expect.poll(scale).toBeGreaterThan(0);
    const start = await scale();
    await canvas.press('-');
    await expect.poll(scale).toBeLessThan(start - 10);
    const zoomed = await scale();
    await canvas.press('+');
    await expect.poll(async () => Math.abs(await scale() - start)).toBeLessThan(12);
    await page.locator('.g54-z').getByLabel('Zoom out').click();
    await expect.poll(async () => Math.abs(await scale() - zoomed)).toBeLessThan(12);
    await search.fill('paCIN');
    await expect(title).toHaveText('Spacing');
    await expect(sheet.locator('.g54-card p')).toHaveText('Definition of Spacing');
    await expect(sheet.locator('.where')).toHaveText('Concept · 3 links');
    await expect(sheet.locator('.g54-ln .t')).toHaveText(['Review', 'Recall', 'Seminar note']);
    await sheet.locator('[data-g=pg-3]').click();
    await expect(title).toHaveText('Seminar note');
    await sheet.getByLabel('Close', { exact: true }).click();
    await expect(title).toHaveCount(0);
    await canvas.press('0');
    await expect.poll(async () => Math.abs(await scale() - start)).toBeLessThan(12);
  });

  await test.step('G1 · local concepts and server folder filters, independent saved positions', async () => {
    await page.locator('[data-gf=c]').click();
    await expect(canvas).toHaveAccessibleName(/4 pages and 3 links/);
    await search.fill('Seminar note');
    await expect(title).toHaveCount(0);
    await page.locator('[data-gf=all]').click();
    await expect(canvas).toHaveAccessibleName(/5 pages and 4 links/);
    expect(await calls()).toHaveLength(1);
    const folder = page.locator('.tb-pick');
    await folder.click();
    await page.getByRole('menuitemradio', { name: 'Seminar' }).click();
    await expect(canvas).toHaveAccessibleName(/3 pages and 2 links/);
    expect((await calls()).at(-1)?.query).toEqual({ view: 'compact', folder_id: 'f1' });
    await expect.poll(() => savedPlaces(page, library, 'f1')).toBe(3);
    expect(await savedPlaces(page, library)).toBe(5);
    await folder.click();
    await page.getByRole('menuitemradio', { name: 'All folders' }).click();
    await expect(canvas).toHaveAccessibleName(/5 pages and 4 links/);
    expect((await calls()).at(-1)?.graphTag).toMatch(/^"[a-f0-9]{64}"$/);
  });

  await test.step('R061 · choose the lines', async () => {
    await page.getByRole('button', { name: 'Lines', exact: true }).click();
    const lines = page.getByLabel('Lines on the graph');
    await lines.getByRole('switch', { name: 'Links in the text' }).click();
    await expect(canvas).toHaveAccessibleName(/5 pages and 0 links/);
    await lines.getByRole('switch', { name: 'Links in the text' }).click();
    await expect(canvas).toHaveAccessibleName(/5 pages and 4 links/);
    await page.keyboard.press('Escape');
    await expect(lines).toHaveCount(0);
    await expect(page.locator('.g54-leg')).toContainText('Concept');
  });

  await test.step('R062 · two fingers move the map, a click chooses without moving it, a frame selects', async () => {
    const box = await canvas.boundingBox();
    if (!box) {throw new Error('No sheet');}
    const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const bar = page.getByRole('toolbar', { name: 'Selection actions' });
    await page.keyboard.down('Shift');
    await page.mouse.move(box.x + 8, box.y + 60);
    await page.mouse.down();
    await page.mouse.move(middle.x, middle.y, { steps: 4 });
    await page.mouse.move(box.x + box.width - 8, box.y + box.height - 60, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.up('Shift');
    await expect(bar).toContainText('5 selected');
    // The bar stands clear of the buttons of the sheet.
    await expect(async () => {
      const [low, high] = await Promise.all([bar.boundingBox(), page.locator('.g54-z').boundingBox()]);
      expect((high?.y ?? 0) + (high?.height ?? 0)).toBeLessThanOrEqual(low?.y ?? 0);
    }).toPass({ timeout: 2000 });
    await bar.getByRole('button', { name: 'Clear selection' }).click();
    await expect(bar).toHaveCount(0);
  });

  await test.step('R062 · arrow keys go to a neighbour, Enter shows the links around a page, Open page leads to the wiki', async () => {
    await canvas.press('ArrowRight');
    await expect(title).toHaveText('Spacing');
    const next = async () => { for (const key of ['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp']) { await canvas.press(key); if (await title.textContent() !== 'Spacing') {return;} } };
    await next();
    await expect(title).not.toHaveText('Spacing');
    await search.fill('Spacing');
    await expect(title).toHaveText('Spacing');
    await search.press('Enter');
    const middle = page.locator('.g62-core h2');
    await expect(middle).toHaveText('Spacing');
    await expect(page.locator('.g62-around [data-page]')).toHaveCount(3);
    await page.locator('.g62-around [data-page=pg-1]').click();
    await expect(middle).toHaveText('Review');
    await page.getByRole('navigation', { name: 'Pages before this one' }).getByRole('button', { name: 'Spacing' }).click();
    await expect(middle).toHaveText('Spacing');
    await page.getByRole('button', { name: 'On the map' }).click();
    await expect(title).toHaveText('Spacing');
    await canvas.press('Enter');
    await page.locator('.g62-core').getByRole('button', { name: 'Open page' }).click();
    await expect(pageTitle).toHaveText('Spacing');
  });

  await test.step('G3 · request only immediate neighbours, open one, return to its position', async () => {
    const before = (await calls()).length;
    await connections.click();
    await expect(sheet.locator('.where')).toHaveText('Connections');
    await expect(sheet.locator('.g54-mini canvas')).toBeVisible();
    await expect(sheet.locator('.g54-ln .t')).toHaveText(['Review', 'Recall', 'Seminar note']);
    await sheet.locator('[data-g=pg-1]').click();
    await expect(pageTitle).toHaveText('Review');
    await expect(sheet.locator('.g54-mini')).toHaveCount(0);
    await connections.click();
    await expect(sheet.locator('.g54-ln .t')).toHaveText(['Spacing', 'Retrieval']);
    expect((await calls()).slice(before).map(call => call.query)).toEqual([{ page_id: 'pg-0' }, { page_id: 'pg-1' }]);
    await sheet.getByRole('button', { name: 'Open in graph' }).click();
    await expect(title).toHaveText('Review');
    await sheet.getByRole('button', { name: 'Open page' }).click();
    await expect(pageTitle).toHaveText('Review');
  });

  await test.step('G2 · Ask about this attaches the selected page to a new draft', async () => {
    await connections.click();
    await sheet.getByRole('button', { name: 'Open in graph' }).click();
    await expect(title).toHaveText('Review');
    await sheet.getByRole('button', { name: 'Ask about this' }).click();
    await expect(page.locator('.cmp--home .cmp__field')).toHaveValue('@Review ');
    await expect(page.locator('.m50-tok')).toHaveText('@Review');
  });
});

test('G4 · leaving a settled graph stops the worker and frees every canvas buffer', async ({ app, page }) => {
  const buffers = await page.evaluateHandle(() => {
    const canvases = new Set<HTMLCanvasElement>();
    const ctx = CanvasRenderingContext2D.prototype;
    // The visible canvas and every picture drawn on it. Other sections can keep their own offscreen canvases.
    const watch = (context: CanvasRenderingContext2D, image?: CanvasImageSource) => {
      if (!context.canvas.closest('.g54-c')) {return;}
      canvases.add(context.canvas);
      if (image && 'getContext' in image && 'tagName' in image) {canvases.add(image);}
    };
    ctx.drawImage = new Proxy(ctx.drawImage, { apply(draw, context: CanvasRenderingContext2D, args: Parameters<typeof ctx.drawImage>) { watch(context, args[0]); draw.apply(context, args); } });
    ctx.fillText = new Proxy(ctx.fillText, { apply(draw, context: CanvasRenderingContext2D, args: Parameters<typeof ctx.fillText>) { watch(context); draw.apply(context, args); } });
    return () => [...canvases].map(canvas => canvas.width * canvas.height * 4);
  });
  const count = 340;
  let started = 0;
  page.on('worker', worker => { if (worker.url().includes('islands.worker')) {started++;} });
  const library = await showGraph(app, page, {
    nodes: Array.from({ length: count }, (_, i) => ({
      title: 'Page ' + i, id: 'pg-' + i, kind: 'concept', hub: false, degree: 2, folder_ids: i % 3 ? ['f1'] : [],
    })),
    edges: Array.from({ length: count }, (_, i) => [i, (i + 1) % count]),
    lines: 'tc'.repeat(count / 2),
  });
  await expect.poll(() => savedPlaces(page, library)).toBe(count);
  expect(started).toBe(1);
  const live = () => buffers.evaluate(read => read().filter(bytes => bytes > 0).length);
  await expect.poll(live).toBeGreaterThan(0);
  await page.locator('[data-rail=wiki]').click();
  await expect(page.locator('.g54-c')).toHaveCount(0);
  await expect.poll(() => page.workers().filter(worker => worker.url().includes('islands.worker')).length).toBe(0);
  await expect.poll(live).toBe(0);
});
