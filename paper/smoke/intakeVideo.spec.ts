import type { ElectronApplication } from 'playwright';
import type { KbLinkInfo } from '../src/types';
import { expect, test } from './fixture';

const address = 'https://example.invalid/river-survey';
const article = 'River survey article';
const transcript = 'River survey transcript';

// Only the two web intake responses are simulated. The text samples go into the
// disposable local library so Open follows real IDs through the normal reader.
async function offlineIntake(app: ElectronApplication) {
  await app.evaluate((_electron, {address, article, transcript}) => {
    const local = globalThis.fetch;
    const calls: Array<{path: string; body: unknown}> = [];
    Object.assign(globalThis, {paperLinkCalls: calls});
    globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : 'url' in input ? input.url : input.href);
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {throw new Error('Offline library only');}
      const path = url.pathname;
      if (path !== '/kb/links/classify' && path !== '/kb/materials/link') {return local(input, init);}
      if (init?.method !== 'POST' || typeof init.body !== 'string') {throw new Error('Expected a JSON POST');}
      const body: unknown = JSON.parse(init.body);
      calls.push({path, body});
      if (path === '/kb/links/classify') {
        return Response.json({
          kind: 'site', url: address, domain: 'example.invalid', label: article, title: article,
          platform: null, video_id: null, duration_ms: null, supported: true, note: null,
          embedded_video: {
            kind: 'video', url: 'https://example.invalid/embed/river', domain: 'example.invalid',
            platform: 'vimeo', video_id: '1234567', title: transcript, label: transcript,
            duration_ms: null, supported: true, note: null, embedded_video: null,
          },
        } satisfies KbLinkInfo);
      }
      if (!body || typeof body !== 'object' || !('mode' in body)) {throw new Error('Missing link mode');}
      async function note(title: string) {
        const response = await local(new URL('/kb/materials/text', url), {
          ...init, body: JSON.stringify({title, text: title + ' offline sample.', folder_id: 'fld-inbox', to_wiki: false}),
        });
        if (!response.ok) {throw new Error('Could not save local sample');}
        const noteData:unknown = await response.json();
        if (!noteData || typeof noteData !== 'object' || !('material' in noteData)) {throw new Error('Missing local material');}
        return noteData;
      }
      const result = await note(body.mode === 'video' ? transcript : article);
      const video = body.mode === 'both' ? (await note(transcript)).material : null;
      return Response.json({...result, video}, {status: 201});
    };
  }, {address, article, transcript});
  return () => app.evaluate(() => {
    const host: object = globalThis;
    if (!('paperLinkCalls' in host) || !Array.isArray(host.paperLinkCalls)) {throw new Error('Missing request log');}
    const calls: Array<unknown> = host.paperLinkCalls;
    return calls;
  });
}

const choices = [
  {name: 'Page text', mode: 'text', keep: 'the article text and its pictures', language: null, titles: [article]},
  {name: 'Transcript', mode: 'video', keep: 'the transcript', language: 'ru', titles: [transcript]},
  {name: 'Both', mode: 'both', keep: 'the article text and the transcript', language: 'de', titles: [article, transcript]},
];

for (const choice of choices) {
  test('embedded video intake with offline samples — ' + choice.name, async ({page, app}) => {
    const requests = await offlineIntake(app);
    await page.locator('[data-rail=materials]').click();
    await expect(page.getByText('Your library is empty')).toBeVisible();
    await page.getByRole('button',{name:'Add material',exact:true}).click();
    const dialog = page.getByRole('dialog', {name: 'Add material'});
    const input = dialog.getByLabel('Link or any text');
    await input.fill(address);
    await input.press('Enter');
    const add = dialog.getByRole('button', {name: 'Add 1', exact: true});
    const options = dialog.getByRole('group', {name: 'Take from the page'});
    await expect(add).toBeEnabled();
    await expect(options).toHaveCount(0);
    expect(await requests()).toEqual([]);
    await add.click();

    const check = {path: '/kb/links/classify', body: {url: address, probe: false}};
    await expect(options.getByRole('button', {name: 'Both'})).toHaveAttribute('aria-pressed', 'true');
    await expect(options.getByRole('button')).toHaveText(['Page text', 'Transcript', 'Both']);
    expect(await requests()).toEqual([check]);
    // Exercise Both as an explicit change from a different option too.
    if (choice.mode === 'both') {await options.getByRole('button', {name: 'Page text'}).click();}
    await options.getByRole('button', {name: choice.name}).click();
    await expect(options.locator('[aria-pressed=true]')).toHaveText(choice.name);
    await expect(dialog.locator('.ai-it small')).toHaveText('keeps ' + choice.keep);
    const language = dialog.getByLabel('Spoken language');
    if (choice.language) {await language.selectOption(choice.language);}
    else {await expect(language).toHaveCount(0);}
    const wiki = dialog.getByRole('switch', {name: 'Add to wiki after reading'});
    await wiki.click();
    if (await wiki.isChecked()) {await wiki.click();}
    await expect(wiki).not.toBeChecked();
    expect(await requests()).toEqual([check]);
    await add.click();

    await expect(dialog).toHaveCount(0);
    const tray = page.getByRole('status', {name: 'Adding materials'});
    await expect(tray.locator('.it-ht b')).toHaveText(choice.titles.length === 2 ? '2 materials added' : '1 material added');
    await expect(tray.locator('.it-n')).toHaveText(choice.titles);
    expect(await requests()).toEqual([check, {path: '/kb/materials/link', body: {
      url: address, mode: choice.mode, language: choice.language, folder_id: 'fld-inbox', to_wiki: false,
    }}]);
    await expect(page.locator('.mt-row')).toHaveCount(choice.titles.length);
    for (const title of choice.titles) {
      await tray.locator('.it-r').filter({hasText: title}).getByRole('button', {name: 'Open'}).click();
      await expect(page.locator('.rdr-title')).toHaveText(title);
      await expect(page.locator('.r50p__view')).toContainText(title + ' offline sample.');
      await page.getByRole('button', {name: 'All materials', exact: true}).click();
    }
  });
}
