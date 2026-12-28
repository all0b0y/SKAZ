import { chromium, expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import path from 'node:path';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';
import type { ViteDevServer } from 'vite';
import type { HarnessHandle } from '../frontend/src/kb/test/harness';

declare const window: Window & { __kbFake: HarnessHandle };

const frontend = path.resolve(__dirname, '../frontend');
const longWord = 'a'.repeat(64);
const prompt = `Explain confident mistakes and cross-entropy in plain language, then compare it with the lecture example. ${longWord}`;
const answer = `The less probability the classifier gives the correct class, the larger the penalty. ${longWord}\n\nA cautious mistake costs less. The transcript gives an example.`;
const draft = `${prompt}\n${answer}\nEnd of the draft.`;
const primaryChat = 'Why is there a logarithm in the loss?';
const secondChat = 'Exam preparation for ML';
let server: ViteDevServer;
let url: string;

const chat = (page: Page) => page.getByRole('region', { name: 'Chat', exact: true });
const openChat = (page: Page, title: string) => page.getByRole('region', { name: 'Chats', exact: true }).getByRole('button', { name: title, exact: true }).click();
const openDocument = (page: Page, type: 'material' | 'page', id: string) => page.evaluate(({ type, id }) => {
  window.__kbFake.services.ui.getState().openDocument({ type, id });
}, { type, id });

async function seed(page: Page) {
  await page.goto(url);
  await expect(page.getByRole('navigation', { name: 'Sections' })).toBeVisible();
  await page.evaluate(({ prompt, answer }) => {
    const conversation = window.__kbFake.world.chats.find((c) => c.id === 'c1');
    const question = conversation?.messages[0];
    const reply = conversation?.messages[1];
    if (!question?.input || !reply) { throw new Error('Missing chat text size fixtures'); }
    question.input.text = prompt;
    question.parts = [{ type: 'text', text: prompt }];
    reply.parts = [{ type: 'text', text: answer }];
  }, { prompt, answer });
  await openChat(page, primaryChat);
  await expect(chat(page).getByText(prompt)).toBeVisible();
  await expect(chat(page).getByText(/A cautious mistake costs less/)).toBeVisible();
  await chat(page).getByRole('textbox', { name: 'Message', exact: true }).fill(draft);
}

async function openAppearance(page: Page) {
  await page.getByRole('button', { name: /^Settings/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  await dialog.getByRole('button', { name: 'Appearance', exact: true }).click();
  return dialog;
}

const setting = (dialog: Locator, name: string, size: 'Small' | 'Medium' | 'Large') => (
  dialog.getByRole('group', { name, exact: true }).getByRole('radio', { name: size, exact: true })
);
const sizeOf = (loc: Locator) => loc.evaluate((el) => getComputedStyle(el).fontSize);
const closeSettings = (dialog: Locator) => dialog.getByRole('button', { name: 'Close', exact: true }).click();
const navText = (page: Page) => page.getByRole('region', { name: 'Chats', exact: true }).getByRole('button', { name: primaryChat, exact: true });

async function chatSizes(page: Page) {
  const region = chat(page);
  return Promise.all([
    region.getByRole('log', { name: 'Conversation' }).getByText(prompt, { exact: true }),
    region.getByRole('article', { name: 'Answer', exact: true }).locator('.kb-msg__body'),
    region.getByRole('textbox', { name: 'Message', exact: true }),
  ].map((loc) => loc.evaluate((node) => {
    const bounds = node.getBoundingClientRect();
    const text = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const lines: Array<DOMRect> = [];
    for (let part = text.nextNode(); part; part = text.nextNode()) {
      // pre-wrap lets invisible trailing whitespace hang past a line; measure rendered words.
      for (const word of (part.textContent ?? '').matchAll(/\S+/g)) {
        range.setStart(part, word.index);
        range.setEnd(part, word.index + word[0].length);
        lines.push(...Array.from(range.getClientRects()).filter((r) => r.width > 0));
      }
    }
    // Vertical scrolling in an overflowing draft is intentional. Horizontal clipping is not.
    const clipped = lines.some((r) => r.left < bounds.left - 1 || r.right > bounds.right + 1);
    return { px: Number.parseFloat(getComputedStyle(node).fontSize), clipped, overflow: node.scrollWidth - node.clientWidth };
  })));
}

async function assertSizes(page: Page, expected: Array<number>) {
  const measured = await chatSizes(page);
  expect(measured.map(({ px }) => px)).toEqual(expected);
  for (const [index, part] of measured.entries()) {
    expect(part.clipped, `${['question', 'reply', 'draft'][index]}: ${JSON.stringify(part)}`).toBe(false);
    expect(part.overflow).toBeLessThanOrEqual(1);
  }
}

test.beforeAll(async () => {
  server = await createServer({ configFile: false, envFile: false, root: frontend, plugins: [react()],
    resolve: { alias: { '@': path.join(frontend, 'src') } }, server: { host: '127.0.0.1', port: 0, hmr: false }, logLevel: 'error' });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === 'string') { throw new Error('Missing local fixture server'); }
  url = `http://127.0.0.1:${address.port}/src/kb/test/harness.html`;
});

test.afterAll(async () => { await server?.close(); });

for (const narrow of [false, true]) {
  test(`chat-only scale and restart on a ${narrow ? '340px' : '772px'} chat pane`, async () => {
    const info = test.info();
    const options = { viewport: { width: narrow ? 960 : 1088, height: 864 },
      colorScheme: narrow ? 'dark' as const : 'light' as const, reducedMotion: 'reduce' as const,
      args: ['--disable-background-networking'] };
    const launch = () => chromium.launchPersistentContext(info.outputPath('profile'), options);
    let context = await launch();
    try {
      context.setDefaultTimeout(8000);
      let page = context.pages()[0] ?? await context.newPage();
      await seed(page);
      if (narrow) { await openDocument(page, 'material', 'm5'); }
      const expectWidth = async () => expect((await chat(page).boundingBox())?.width).toBe(narrow ? 340 : 772);
      await expectWidth();
      // Paper treats the question as a heading, four pixels above the local chat scale.
      await assertSizes(page, [22, 19, 17]);
      await page.evaluate(() => document.fonts.ready);
      await chat(page).screenshot({ path: info.outputPath('chat-medium.png'), animations: 'disabled' });
      const navBefore = await sizeOf(navText(page));

      const settings = await openAppearance(page);
      const heading = settings.getByRole('heading', { name: 'Appearance', exact: true });
      const headersBefore = await sizeOf(heading);
      await setting(settings, 'Chat text size', 'Small').click();
      await expect(setting(settings, 'Text size', 'Medium')).toBeChecked();
      await expect(heading).toHaveCSS('font-size', headersBefore);
      await closeSettings(settings);
      await assertSizes(page, [20, 17, 15]);
      await expect(navText(page)).toHaveCSS('font-size', navBefore);

      const wikiHeading = page.getByRole('complementary', { name: 'Document' }).getByRole('heading', { name: 'Entropy', exact: true });
      const materialHeading = page.getByRole('complementary', { name: 'Document' }).getByRole('heading', { name: 'Lecture 5 — classifiers', exact: true });
      await openDocument(page, 'page', 'p-entropy');
      const wikiBefore = await sizeOf(wikiHeading);
      await openDocument(page, 'material', 'm5');
      const materialBefore = await sizeOf(materialHeading);
      if (!narrow) { await page.evaluate(() => window.__kbFake.services.ui.getState().closeDoc()); }

      await openAppearance(page);
      await setting(settings, 'Chat text size', 'Large').click();
      await expect(setting(settings, 'Text size', 'Medium')).toBeChecked();
      await settings.screenshot({ path: info.outputPath('appearance.png'), animations: 'disabled' });
      await closeSettings(settings);
      await expectWidth();
      await assertSizes(page, [26, 23, 21]);
      await chat(page).screenshot({ path: info.outputPath('chat-large.png'), animations: 'disabled' });
      await expect(navText(page)).toHaveCSS('font-size', navBefore);
      await openDocument(page, 'page', 'p-entropy');
      await expect(wikiHeading).toHaveCSS('font-size', wikiBefore);
      await openDocument(page, 'material', 'm5');
      await expect(materialHeading).toHaveCSS('font-size', materialBefore);

      await openAppearance(page);
      await setting(settings, 'Text size', 'Small').click();
      await expect(setting(settings, 'Chat text size', 'Large')).toBeChecked();
      await closeSettings(settings);
      await expect(navText(page)).not.toHaveCSS('font-size', navBefore);
      await assertSizes(page, [26, 23, 21]);
      await openChat(page, secondChat);
      await expect(chat(page).getByRole('textbox', { name: 'Message', exact: true })).toHaveCSS('font-size', '21px');
      await openChat(page, primaryChat);
      await assertSizes(page, [26, 23, 21]);

      await context.close();
      context = await launch();
      context.setDefaultTimeout(8000);
      page = context.pages()[0] ?? await context.newPage();
      await seed(page);
      await assertSizes(page, [26, 23, 21]);
      const restarted = await openAppearance(page);
      await expect(setting(restarted, 'Chat text size', 'Large')).toBeChecked();
      await expect(setting(restarted, 'Text size', 'Small')).toBeChecked();
    } finally {
      await context.close();
    }
  });
}
