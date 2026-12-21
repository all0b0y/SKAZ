import type { ElectronApplication, Page } from 'playwright';
import { expect, test } from './fixture';

declare global {
  var resumeIntakeCheck: () => void;
}

const rejected = 'https://example.invalid/bad';
const held = 'https://example.invalid/hold';
const next = 'https://example.invalid/next';

// Hold the first check in Electron so cancellation covers an outstanding IPC,
// without running a web fetch or allowing any link to reach the importer.
async function offlineChecks(app: ElectronApplication) {
  await app.evaluate((_electron, {held, rejected}) => {
    const local = globalThis.fetch;
    const calls: Array<unknown> = [];
    Object.assign(globalThis, {paperIntakeCalls: calls});
    globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : 'url' in input ? input.url : input.href);
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {throw new Error('Offline library only');}
      const path = url.pathname;
      if (!['/kb/links/classify', '/kb/materials/link', '/kb/materials/text'].includes(path)) {
        return local(input, init);
      }
      if (init?.method !== 'POST' || typeof init.body !== 'string') {throw new Error('Expected a JSON POST');}
      const body: unknown = JSON.parse(init.body);
      if (path === '/kb/materials/link') {
        calls.push({path, body});
        throw new Error('Unexpected link import');
      }
      if (path === '/kb/materials/text') {
        calls.push({path, body});
        if (!body || typeof body !== 'object' || !('to_wiki' in body) || body.to_wiki !== false) {
          throw new Error('Unexpected Wiki submission');
        }
        return local(input, init);
      }
      if (!body || typeof body !== 'object' || !('url' in body)) {throw new Error('Missing URL');}
      calls.push(body.url);
      if (body.url === held) {
        await new Promise<void>(resolve => {Object.assign(globalThis, {resumeIntakeCheck: resolve});});
      }
      if (body.url === rejected) {return Response.json({detail: 'Sample page unavailable.'}, {status: 422});}
      return Response.json({supported: true, embedded_video: null});
    };
  }, {held, rejected});
  return () => app.evaluate(() => {
    const host: object = globalThis;
    if (!('paperIntakeCalls' in host) || !Array.isArray(host.paperIntakeCalls)) {throw new Error('Missing intake log');}
    const calls: Array<unknown> = host.paperIntakeCalls;
    return calls;
  });
}

async function stage(page: Page, value: string) {
  const field = page.getByLabel('Link or any text');
  await field.fill(value);
  await field.press('Enter');
  await expect(field).toHaveValue('');
}

test('failed link keeps the note staged for explicit Add without enabling Wiki', async ({app, page}) => {
  const calls = await offlineChecks(app);
  await page.evaluate(async () => {
    const updated = await window.skaz.request({method: 'PUT', path: '/kb/settings/wiki',
      body: {auto_add_text: true, auto_add_files_links: false}});
    if (!updated.ok) {throw new Error(updated.detail);}
  });
  await page.locator('[data-rail=materials]').click();
  await expect(page.getByText('Your library is empty')).toBeVisible();
  await page.keyboard.press('Control+i');
  const dialog = page.getByRole('dialog', {name: 'Add material'});
  const wiki = dialog.getByRole('switch', {name: 'Add to wiki after reading'});
  await stage(page, 'Field observation');
  await expect(wiki).toBeChecked();
  await stage(page, rejected);
  const batch=dialog.getByRole('checkbox',{name:'Add to wiki after reading'});
  await expect(batch).toHaveAttribute('aria-checked','mixed');
  await expect(dialog.getByRole('checkbox',{name:'Add Field observation to Wiki'})).toBeChecked();
  await expect(dialog.getByRole('checkbox',{name:/Add example.invalid/})).not.toBeChecked();
  await batch.click();
  await expect(wiki).toBeChecked();
  await wiki.click();
  await expect(wiki).not.toBeChecked();
  expect(await calls()).toEqual([]);
  await dialog.getByRole('button', {name: 'Add 2', exact: true}).click();
  await expect(dialog.locator('.ai-it').filter({hasText: 'example.invalid/bad'}).locator('.ai-bad'))
    .toHaveText('Sample page unavailable.');
  await expect(wiki).not.toBeChecked();
  const remaining = dialog.getByRole('button', {name: 'Add 1', exact: true});
  await expect(remaining).toBeEnabled();
  await expect(page.locator('.mt-row')).toHaveCount(0);
  expect(await calls()).toEqual([rejected]);
  await remaining.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.it-ht b')).toHaveText('1 material added');
  await expect(page.locator('.mt-row')).toHaveCount(1);
  await expect(page.locator('.mt-row')).toContainText('Field observation');
  expect(await calls()).toEqual([rejected, {path: '/kb/materials/text', body: {
    text: 'Field observation', folder_id: 'fld-inbox', to_wiki: false,
  }}]);
});

for (const action of ['Cancel', 'Escape']) {
  test(action + ' during a link check stops later checks and imports', async ({app, page}) => {
    const calls = await offlineChecks(app);
    await page.locator('[data-rail=materials]').click();
    await expect(page.getByText('Your library is empty')).toBeVisible();
    await page.keyboard.press('Control+i');
    const dialog = page.getByRole('dialog', {name: 'Add material'});
    await stage(page, held + ' ' + next);
    const add = dialog.getByRole('button', {name: 'Add 2', exact: true});
    await add.click();
    await expect.poll(calls).toEqual([held]);
    await expect(add).toBeDisabled();
    if (action === 'Escape') {await page.keyboard.press('Escape');}
    else {await dialog.getByRole('button', {name: 'Cancel'}).click();}
    await expect(dialog).toHaveCount(0);

    // Reopen before releasing the old response. The new dialog must stay
    // independent and finish its own check through the same IPC channel.
    await page.keyboard.press('Control+i');
    await stage(page, rejected);
    await app.evaluate(() => globalThis.resumeIntakeCheck());
    await dialog.getByRole('button', {name: 'Add 1', exact: true}).click();
    await expect(dialog.locator('.ai-bad')).toHaveText('Sample page unavailable.');
    await expect(dialog.locator('[data-act=ai-add]')).toBeDisabled();
    expect(await calls()).toEqual([held, rejected]);
    await dialog.getByRole('button', {name: 'Cancel'}).click();
    await expect(page.locator('.it-tray, .mt-row')).toHaveCount(0);
  });
}
