import type { Page } from 'playwright';
import { chatTest, expect, test } from './fixture';
import { savedPlaces, showGraph } from './showGraph';
import type { GraphSample } from './showGraph';

test('A4, G5 · Graph sits between Wiki and Explore and opens an empty library', async ({ page }) => {
  const rail = page.locator('[data-rail=wiki] + [data-rail=graph]');
  await expect(rail).toHaveAccessibleName('Graph');
  await expect(page.locator('[data-rail=graph] + [data-rail=explore]')).toBeVisible();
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

// Measure zoom on an actual rendered edge. Panning to a search result and
// opening its card may move either endpoint, but should preserve the distance.
async function watchScale(page: Page) {
  const read = await page.evaluateHandle(() => {
    let x = 0, y = 0, pending = false, length = 0;
    const ctx = CanvasRenderingContext2D.prototype;
    const path = Path2D.prototype;
    const { clearRect } = ctx;
    const { moveTo, lineTo } = path;
    ctx.clearRect = function (...args) {
      if (this.canvas.closest('.g54-c')) {pending = true;}
      clearRect.apply(this, args);
    };
    path.moveTo = function (a, b) {
      if (pending) {x = a; y = b;}
      moveTo.call(this, a, b);
    };
    path.lineTo = function (a, b) {
      if (pending) {length = Math.hypot(a - x, b - y); pending = false;}
      lineTo.call(this, a, b);
    };
    return () => length;
  });
  return () => read.evaluate(measure => measure());
}

chatTest('G1–G3 · zoom, search, filter, follow connections and return to the graph', async ({ app, page }) => {
  const scale = await watchScale(page);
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
    const start = await scale();
    expect(start).toBeGreaterThan(0);
    await search.fill('paCIN');
    await expect(title).toHaveText('Spacing');
    await expect.poll(scale).toBeCloseTo(start);
    await sheet.getByLabel('Close', { exact: true }).click();
    await search.clear();
    await expect(title).toHaveCount(0);
    await canvas.press('-');
    await expect.poll(scale).toBeLessThan(start);
    const zoomed = await scale();
    await canvas.press('+');
    await expect.poll(scale).toBeCloseTo(start);
    await page.locator('.g54-z').getByLabel('Zoom out').click();
    await expect.poll(scale).toBeCloseTo(zoomed);
    await search.fill('paCIN');
    await expect(title).toHaveText('Spacing');
    await expect(sheet.locator('.g54-card p')).toHaveText('Definition of Spacing');
    await expect(sheet.locator('.where')).toHaveText('Concept · 3 links');
    await expect(sheet.locator('.g54-ln .t')).toHaveText(['Review', 'Recall', 'Seminar note']);
    expect(await scale()).toBeCloseTo(zoomed);
    await sheet.locator('[data-g=pg-3]').click();
    await expect(title).toHaveText('Seminar note');
    await sheet.getByLabel('Close', { exact: true }).click();
    await expect(title).toHaveCount(0);
    await canvas.press('0');
    await expect.poll(scale).toBeCloseTo(start);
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

  await test.step('G2 · arrow keys follow degree order and Enter opens the selected wiki page', async () => {
    await canvas.press('ArrowRight');
    await expect(title).toHaveText('Spacing');
    await canvas.press('ArrowDown');
    await expect(title).toHaveText('Review');
    await canvas.press('ArrowLeft');
    await expect(title).toHaveText('Spacing');
    await canvas.press('Enter');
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

test('G4 · leaving a settled graph stops the worker and frees both canvas buffers', async ({ app, page }) => {
  const buffers = await page.evaluateHandle(() => {
    const canvases = new Set<HTMLCanvasElement>();
    const ctx = CanvasRenderingContext2D.prototype;
    // Track the two actual surfaces in each graph blit. Other sections can
    // keep their own offscreen canvases, even after their elements disappear.
    ctx.drawImage = new Proxy(ctx.drawImage, {
      apply(draw, context: CanvasRenderingContext2D, args: Parameters<typeof ctx.drawImage>) {
        const image = args[0];
        if (context.canvas.closest('.g54-c') && 'getContext' in image && 'tagName' in image) {
          canvases.add(context.canvas);
          canvases.add(image);
        }
        draw.apply(context, args);
      },
    });
    return () => [...canvases].map(canvas => canvas.width * canvas.height * 4);
  });
  const count = 340;
  const library = await showGraph(app, page, {
    nodes: Array.from({ length: count }, (_, i) => ({
      title: 'Page ' + i, id: 'pg-' + i, kind: 'concept', hub: false, degree: 2, folder_ids: [],
    })),
    edges: Array.from({ length: count }, (_, i) => [i, (i + 1) % count]),
  });
  await expect.poll(() => savedPlaces(page, library)).toBe(count);
  const workers = () => page.workers().filter(worker => worker.url().includes('layout.worker'));
  await expect.poll(workers).toHaveLength(1);
  expect(workers()[0]?.url()).toMatch(/^file:/);
  const live = () => buffers.evaluate(read => read().filter(bytes => bytes > 0).length);
  await expect.poll(live).toBe(2);
  await page.locator('[data-rail=wiki]').click();
  await expect(page.locator('.g54-c')).toHaveCount(0);
  await expect.poll(workers).toHaveLength(0);
  await expect.poll(live).toBe(0);
});
