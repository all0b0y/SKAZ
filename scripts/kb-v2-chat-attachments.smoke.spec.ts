import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { copyFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { launchIsolatedSmoke } from './isolatedSmoke';
import type { KbMaterialSummary } from '../frontend/src/api/kb/types.gen';
import type {} from '../frontend/src/api/bridge';

const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

test('V2 imports a disk-backed chat drop and a clipboard image through the native bridge', async () => {
  test.setTimeout(90_000);
  const { app, close, profile } = await launchIsolatedSmoke('skaz-v2-attachments-');
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await expect.poll(() => page.evaluate(async () => (await window.skaz.getBackendStatus()).phase),
      { timeout: 60_000 }).toBe('ready');
    const dialog = page.getByRole('dialog', { name: 'Welcome to SKAZ' });
    await dialog.getByRole('button', { name: 'Next' }).click();
    await dialog.getByRole('button', { name: 'Skip' }).click();
    await dialog.getByRole('button', { name: 'Skip' }).click();
    await dialog.getByRole('button', { name: 'Create library' }).click();
    await dialog.getByRole('button', { name: 'Open SKAZ' }).click();
    await expect(dialog).toHaveCount(0);

    const chats = page.getByRole('region', { name: 'Chats', exact: true });
    if (!await chats.isVisible()) { await page.getByRole('button', { name: 'Chats', exact: true }).first().click(); }
    await chats.getByRole('button', { name: 'New chat', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Chat', exact: true })
      .getByRole('heading', { name: 'New chat', exact: true })).toBeVisible();
    const countBefore = await page.evaluate(() => window.skaz.request<number>({ method: 'GET', path: '/kb/chats/count' }));
    expect(countBefore).toMatchObject({ ok: true, data: 0 });
    const log = page.getByRole('log', { name: 'Conversation' });
    const draft = page.getByRole('list', { name: 'Draft attachments' });
    const editor = page.getByRole('textbox', { name: 'Message' });
    await expect(editor).toBeVisible();

    const fixtures = path.join(__dirname, '..', 'electron', 'nativeIntake041', 'fixtures');
    const originalDocx = path.join(fixtures, 'sample-note.docx');
    const originalPng = path.join(fixtures, 'sample-chart.png');
    const docx = path.join(profile, 'Documents', 'sample-note.docx');
    const docxBefore = hash(originalDocx);
    const pngBefore = hash(originalPng);
    copyFileSync(originalDocx, docx);
    expect(hash(docx)).toBe(docxBefore);
    const box = await log.boundingBox();
    if (!box) { throw new Error('The draft drop surface is not visible.'); }
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + box.height / 3);
    // CDP creates a genuine Chromium disk-backed File. The production chat does the drop handling.
    const drag = { x, y, data: { items: [], files: [docx], dragOperationsMask: 1 } };
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', ...drag });
      await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', ...drag });
      await expect(page.getByText('Drop files to attach')).toBeVisible();
      await cdp.send('Input.dispatchDragEvent', { type: 'drop', ...drag });
    } finally {
      await cdp.detach();
    }
    const document = draft.locator('[data-state="ready"]');
    await expect(document).toHaveCount(1);
    await expect(document.getByText('sample-note.docx', { exact: true })).toBeVisible();
    await expect(document.getByRole('checkbox', { name: 'In wiki: sample-note.docx' })).toBeChecked();
    expect(hash(docx)).toBe(docxBefore);

    // Use fixture bytes with a ClipboardEvent so this does not touch the system clipboard.
    // The renderer, preload, main validation/import and local backend are all production code.
    await editor.click();
    await editor.evaluate((target, bytes) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', 'Mixed paste text');
      clipboardData.items.add(new File([new Uint8Array(bytes)], 'image.png', { type: 'image/png' }));
      target.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }, Array.from(readFileSync(originalPng)));
    await expect(editor).toHaveText('Mixed paste text');
    await expect(draft.locator('[data-state="ready"]')).toHaveCount(2);
    await expect.poll(() => draft.locator('img').evaluate((img) => 'naturalWidth' in img ? img.naturalWidth : 0)).toBeGreaterThan(0);

    const saved = await page.evaluate(async () => ({
      materials: await window.skaz.request<Array<KbMaterialSummary>>({ method: 'GET', path: '/kb/materials' }),
      chatCount: await window.skaz.request<number>({ method: 'GET', path: '/kb/chats/count' }),
    }));
    expect(saved.materials.ok).toBe(true);
    if (!saved.materials.ok) { throw new Error(saved.materials.detail); }
    expect(saved.materials.data.map(({ kind }) => kind)).toEqual(expect.arrayContaining(['docx', 'image']));
    expect(saved.chatCount).toMatchObject({ ok: true, data: 0 });
    await expect(log.locator('[data-message-id]')).toHaveCount(0);
    expect(hash(originalDocx)).toBe(docxBefore);
    expect(hash(docx)).toBe(docxBefore);
    expect(hash(originalPng)).toBe(pngBefore);
  } finally {
    await close();
  }
});
