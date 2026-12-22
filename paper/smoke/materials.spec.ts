import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ElectronApplication, Page } from 'playwright';
import { expect, studyTest, test } from './fixture';

declare global {
  var resumeMaterialPage: () => void;
}

async function materials(page: Page, titles: Array<string> = []) {
  if (titles.length) {await page.evaluate(async rows => {
    for (const title of rows) {
      const result = await window.skaz.request({
        method: 'POST', path: '/kb/materials/text',
        body: {title, text: title + ' local text for reading', folder_id: 'fld-inbox', to_wiki: false},
      });
      if (!result.ok) {throw new Error(result.detail);}
    }
  }, titles);}
  await page.locator('[data-rail=materials]').click();
  await expect(page.locator('.m50pg')).toBeVisible();
  await expect(page.locator('[data-act=mt-folder][data-id=all] .n')).toHaveText(String(titles.length));
}

async function stage(page: Page, content: string) {
  const field = page.getByLabel('Link or any text');
  await field.fill(content);
  await field.press('Enter');
  await expect(field).toHaveValue('');
}

async function noWiki(page: Page) {
  const auto = page.getByLabel('Add to wiki after reading',{exact:true});
  await auto.click();
  if (await auto.isChecked()) {await auto.click();}
  await expect(auto).not.toBeChecked();
}

async function closeReader(page: Page) {
  await page.getByRole('button', {name: 'All materials', exact: true}).click();
  await expect(page.locator('.m50pg')).toBeVisible();
}

// Capture writes inside the disposable process. The system clipboard is untouched.
async function captureCopy(app: ElectronApplication) {
  await app.evaluate(({clipboard}) => {
    clipboard.writeText = async text => { Object.assign(globalThis, {paperCopied: text}); };
  });
  return () => app.evaluate(() => {
    const copied: unknown = Object.getOwnPropertyDescriptor(globalThis, 'paperCopied')?.value;
    return typeof copied === 'string' ? copied : '';
  });
}

test('intake stages addresses locally, rejects malformed input and escapes titles', async ({page}) => {
  await materials(page);
  await expect(page.getByText('Your library is empty')).toBeVisible();
  await page.getByRole('button',{name:'Add material',exact:true}).click();
  const dlg = page.getByRole('dialog', {name: 'Add material'});
  const submit = dlg.locator('[data-act=ai-add]');
  await expect(submit).toBeDisabled();
  await stage(page, 'https://[');
  await expect(dlg.locator('.ai-bad')).toHaveText('Enter a valid web address.');
  await expect(submit).toBeDisabled();
  await dlg.getByLabel('Remove Link').click();
  await stage(page, 'https://example.invalid/page\nhttps://youtu.be/skip\nhttps://example.invalid/movie.mp4');
  await expect(dlg.locator('.ai-it')).toHaveCount(3);
  await expect(dlg.locator('.ai-bad')).toContainText('downloaded');
  await expect(submit).toHaveText('Add 2');
  await dlg.getByLabel('Spoken language').selectOption('ru');
  await expect(dlg.getByLabel('Spoken language')).toHaveValue('ru');
  await dlg.getByLabel('Remove youtu.be/skip').click();
  await expect(dlg.getByLabel('Spoken language')).toHaveCount(0);
  await stage(page, '<img alt="local" src=x> & <b>text</b>');
  await expect(dlg.locator('.ai-it').last()).toContainText('<img alt="local"');
  await expect(dlg.locator('.ai-it img')).toHaveCount(0);
  await noWiki(page);
  await dlg.getByText('Cancel').click();
  await expect(dlg).toHaveCount(0);
  await expect(page.locator('.mt-row')).toHaveCount(0);
  // Verify the exact button handoff without starting a microphone session.
  await page.evaluate(() => {
    const original = window.dispatchEvent;
    window.dispatchEvent = event => {
      if (event.type !== 'paper:record') {return original.call(window, event);}
      window.dispatchEvent = original;
      document.body.dataset.recordRequested = 'yes';
      return true;
    };
  });
  await page.getByRole('button',{name:'Add material',exact:true}).click();
  await dlg.getByText('Record instead').click();
  await expect(page.locator('body')).toHaveAttribute('data-record-requested','yes');
  await expect(dlg).toHaveCount(0);
});

test('[perf:P35] multi-note intake, progress, details and persistent reading', async ({page}) => {
  await materials(page);
  await page.keyboard.press('Control+i');
  await stage(page, 'Field observation');
  const field = page.getByLabel('Link or any text');
  await field.fill('Second observation');
  await field.press('End');
  await field.press('Shift+Enter');
  await field.press('End');
  await field.pressSequentially('Another line');
  await page.locator('[data-act=ai-add]').click();
  await expect(page.locator('.ai-it')).toHaveCount(2);
  await noWiki(page);
  await page.getByRole('button', {name: 'Add 2', exact: true}).click();
  const tray = page.locator('.it-tray');
  await expect(tray).toContainText('2 materials added');
  await tray.getByLabel('Hide details').click();
  await expect(tray.locator('.it-r')).toHaveCount(0);
  await tray.getByLabel('Show details').click();
  await expect(tray.locator('.it-r')).toHaveCount(2);
  await expect(page.locator('.mt-row')).toHaveCount(2);
  await tray.getByText('Open').first().click();
  await tray.getByLabel('Close').click();
  await expect(page.locator('.rdr-title')).toContainText('Field observation');
  await closeReader(page);
  const first = page.locator('.mt-row').filter({hasText: 'Field observation'});
  await expect(first.locator('.mt-read')).toHaveCount(0);
  await expect(first.locator('.mt-date')).toBeVisible();
  await expect(first.locator('.mt-date button')).toHaveText('');
  await first.dblclick();
  await expect(page.locator('.rdr-title')).toContainText('Field observation');
});

test('catalog full-text search keeps the query, opens a material and hides reading progress', async ({page}) => {
  await materials(page, ['Field observations']);
  await page.getByLabel('Search materials').fill('local text');
  await page.getByText('Search text in all materials').click();
  const input = page.locator('.ps-top input');
  await expect(input).toHaveValue('local text');
  const hit = page.locator('.ps-row[data-group=materials]').first();
  await expect(hit).toContainText('Field observations');
  await expect(hit).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.ps-row--ask')).toHaveCount(0);
  await expect(page.locator('.ps-kv')).toBeVisible();
  await expect(page.locator('.ps-kv')).not.toContainText(/Not opened|Read|%/);
  await input.press('Enter');
  await expect(page.locator('.rdr-title')).toContainText('Field observations');
});

test('[perf:P29] [perf:P31] [perf:P32] page boundaries, folded search, kind, status, sort and shelf', async ({page, app}) => {
  const titles = Array.from({length: 41}, (_, i) => 'Journal ' + String(i).padStart(2, '0'));
  await materials(page, [...titles, 'Лёд']);
  const rows = page.locator('.mt-row');
  const input = page.getByLabel('Search materials');
  const bar = page.getByRole('toolbar', {name: 'Selection actions'});
  const copied = await captureCopy(app);
  await expect(rows).toHaveCount(40);

  // Hold the first cursor request so immediate Copy must wait for the real
  // remaining rows. On the second request simulate a cursor that makes no progress.
  await app.evaluate(() => {
    const local = globalThis.fetch;
    const held = new Promise<void>(resolve => {Object.assign(globalThis, {resumeMaterialPage: resolve});});
    let first = true;
    globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : 'url' in input ? input.url : input.href);
      if (url.pathname === '/kb/paper/materials' && url.searchParams.has('after_id') && url.searchParams.get('limit') === '80') {
        if (first) {first = false; await held;}
        else {
          globalThis.fetch = local;
          return Response.json({items: [], more: true});
        }
      }
      return local(input, init);
    };
  });
  await rows.first().press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+c');
  await expect(bar).toHaveCount(0);
  expect(await copied()).toBe('');
  await page.keyboard.press('Delete');
  await expect(page.locator('.toast')).toContainText('Wait for the selection to finish.');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const canDrag = await rows.first().evaluate(row => row.dispatchEvent(new DragEvent('dragstart', {
    bubbles: true, cancelable: true, dataTransfer: new DataTransfer(),
  })));
  expect(canDrag).toBe(false);
  await app.evaluate(() => globalThis.resumeMaterialPage());
  await expect(bar).toContainText('42 selected');
  await expect.poll(async () => (await copied()).split('\n').sort()).toEqual([...titles, 'Лёд'].sort());
  await expect(rows).toHaveCount(40);
  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);

  await rows.first().press('ControlOrMeta+a');
  await expect(page.locator('.toast')).toContainText('Couldn’t select all materials.');
  await expect(bar).toHaveCount(0);
  await rows.first().press('ControlOrMeta+a');
  await expect(bar).toContainText('42 selected');
  await rows.first().press('Delete');
  const removal = page.getByRole('dialog', {name: 'Remove materials'});
  await expect(removal).toContainText('Remove 42 materials');
  await removal.getByRole('button', {name: 'Cancel'}).click();
  await expect(removal).toHaveCount(0);
  await expect(bar).toContainText('42 selected');

  await input.fill('journal');
  await expect(bar).toHaveCount(0);
  await expect(rows).toHaveCount(40);
  await rows.first().press('ControlOrMeta+a');
  await expect(bar).toContainText('41 selected');
  await rows.first().press('ControlOrMeta+c');
  await expect.poll(async () => (await copied()).split('\n').sort()).toEqual([...titles].sort());
  await input.fill('');
  await expect(bar).toHaveCount(0);
  await expect(rows).toHaveCount(40);
  await rows.last().scrollIntoViewIfNeeded();
  await expect(rows).toHaveCount(42);
  await expect(rows.locator('.mt-name')).toHaveCount(42);
  await input.fill('ЛЕД');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Лёд');
  await input.fill('journal 00');
  await expect(rows).toContainText('Journal 00');
  await input.fill('');
  await expect(rows).toHaveCount(40);
  async function chooseKind(name:string) {
    await page.getByRole('button', {name:'Kind', exact:true}).click();
    await page.getByRole('option', {name, exact:true}).click();
  }
  for (const name of ['PDF','Books','Web','Recordings','Presentations','DOCX','Images']) {
    await chooseKind(name);
    await expect(page.getByText('No materials found')).toBeVisible();
    await expect(page.getByLabel('Kind',{exact:true})).toHaveText(name);
    await page.getByText('Clear filters').click();
    await expect(rows.first()).toBeVisible();
  }
  await chooseKind('Notes');
  await expect(rows).toHaveCount(40);
  await chooseKind('All');
  await expect(page.getByText('Needs a look')).toHaveCount(0);
  for (const label of ['Processing', 'Import failed']) {
    const filter = page.locator('[data-act=mt-status]').filter({hasText: label});
    await filter.click();
    await expect(page.getByText('No materials found')).toBeVisible();
    await filter.click();
    await expect(rows.first()).toBeVisible();
  }
  const sort = page.locator('.m50t').getByLabel('Sort');
  for (const option of ['Publication date','Most cited in the wiki','Recently added','Title']) {
    await sort.click();
    await page.getByRole('option', {name: option}).click();
    await expect(sort).toHaveText(option);
  }
  await expect(rows.first()).toContainText('Journal 00');
  await page.getByLabel('Shelf', {exact: true}).click();
  const cover = page.locator('.m50s__b').first();
  await cover.hover();
  await cover.click();
  await expect(page.locator('.m50p__t')).toHaveText('Journal 00');
  await page.locator('.m50p__acts').getByText('Open').click();
  await expect(page.locator('.rdr-title')).toHaveText('Journal 00');
  await closeReader(page);
  await expect(page.locator('.m50s__add button')).toHaveCount(0);
  await page.getByRole('button',{name:'Add material',exact:true}).click();
  await page.getByLabel('Link or any text').press('Escape');
  await page.locator('.m50t__v').getByLabel('List').click();
  await expect(rows.first()).toBeVisible();
});

test('folder menu, material picker, drag, multi-selection and destructive confirmation', async ({page}) => {
  await materials(page, ['One', 'Two', 'Three']);
  await page.locator('.sd-group').filter({hasText:/^Folders$/}).click({button: 'right'});
  const menu = page.getByRole('menu');
  await menu.getByText('New folder').click();
  const dialog = page.locator('.scrim .dialog');
  await dialog.getByLabel('Name').fill('Field notes');
  await dialog.getByText('Create').click();
  await expect(page.locator('.tb-crumb h1')).toContainText('Field notes');
  const folder = page.locator('[data-act=mt-folder]').filter({hasText: 'Field notes'});
  await folder.click({button: 'right'});
  await menu.getByText('Rename').click();
  await page.locator('.paper-rename input').fill('Field notes 2');
  await page.locator('.paper-rename').getByText('Save').click();
  await expect(folder).toContainText('Field notes 2');
  await page.getByRole('button',{name:'Add material',exact:true}).click();
  await stage(page, 'Folder preselected');
  await expect(dialog.getByLabel('Folder', {exact:true})).toHaveText('Field notes 2');
  await dialog.getByLabel('Folder', {exact:true}).click();
  await page.getByRole('option', {name: /Inbox/}).click();
  await expect(dialog.getByLabel('Folder', {exact:true})).toHaveText('Inbox');
  await dialog.getByText('Cancel').click();
  await page.locator('[data-act=mt-folder][data-id=all]').click();
  const rows = page.locator('.mt-row');
  await expect(rows).toHaveCount(3);
  await rows.first().click();
  const picker = page.locator('.m50p__dl').getByLabel('Folder', {exact:true});
  await picker.click();
  await page.getByRole('option', {name:/Field notes 2/}).click();
  await expect(picker).toHaveText('Field notes 2');
  await rows.nth(1).dragTo(folder);
  await expect(folder.locator('.n')).toHaveText('2');
  await folder.click({button: 'right'});
  await expect(menu.getByText('Remove…')).toBeDisabled();
  await page.keyboard.press('Escape');
  await folder.click();
  await expect(rows).toHaveCount(2);
  await rows.first().click();
  await rows.last().click({modifiers:['Shift']});
  const bar = page.getByRole('toolbar', {name: 'Selection actions'});
  await expect(bar).toContainText('2 selected');
  await bar.getByRole('button', {name:'Move',exact:true}).click();
  await dialog.getByLabel('Folder', {exact:true}).click();
  await page.getByRole('option', {name:/Inbox/}).click();
  await dialog.getByRole('button', {name:'Move',exact:true}).click();
  await expect(rows).toHaveCount(0);
  await expect(folder.locator('.n')).toHaveText('0');
  await expect(dialog.locator('.mt-outcomes li')).toHaveCount(2);
  await dialog.getByRole('button',{name:'Done'}).click();
  await folder.press('Control+Backspace');
  await dialog.getByText('Remove', {exact:true}).click();
  await expect(folder).toHaveCount(0);
  await expect(rows).toHaveCount(3);
  await rows.first().press('Control+a');
  await expect(bar).toContainText('3 selected');
  await bar.getByText('Remove').click();
  await dialog.getByText('Cancel').click();
  await expect(rows).toHaveCount(3);
  await bar.getByText('Remove').click();
  await dialog.getByText('Remove', {exact:true}).click();
  await expect(dialog.locator('.mt-outcomes li')).toHaveCount(3);
  await dialog.getByRole('button',{name:'Done'}).click();
  await expect(page.getByText('Your library is empty')).toBeVisible();
});

test('Finder actions, keyboard preview, single confirmation and context menus', async ({page, app}) => {
  const copied = await captureCopy(app);
  await materials(page, ['One','Two','Three']);
  const rows = page.locator('.mt-row');
  const dialog = page.locator('.scrim .dialog');
  const bar = page.getByRole('toolbar', {name:'Selection actions'});
  const pane = page.locator('.m50p__t');
  const menu = page.getByRole('menu');
  await rows.first().press('Space');
  await expect(pane).toHaveText(await rows.first().locator('.mt-name').innerText());
  await rows.first().press('ArrowDown');
  await expect(pane).toHaveText(await rows.nth(1).locator('.mt-name').innerText());
  await rows.nth(1).press('Shift+ArrowDown');
  await expect(bar).toContainText('2 selected');
  await bar.getByLabel('Clear selection').click();
  await rows.first().press('Enter');
  await page.locator('.paper-rename input').fill('Revised');
  await page.locator('.paper-rename').getByRole('button', {name:'Save'}).click();
  await expect(rows.first()).toContainText('Revised');
  await rows.first().press('Control+c');
  await expect.poll(copied).toBe('Revised');
  await rows.first().click({button:'right'});
  await menu.getByText('Rename').click();
  await page.locator('.paper-rename').getByText('Cancel').click();
  await rows.first().click({button:'right'});
  await menu.getByText('Move to folder…').click();
  await dialog.getByText('Cancel').click();
  await rows.first().click({button:'right'});
  await menu.getByText('Remove…').click();
  await expect(dialog).toContainText('Wiki pages removed');
  await dialog.getByText('Cancel').click();
  await rows.first().click({button:'right'});
  await menu.getByText('Open').click();
  await expect(page.locator('.rdr-title')).toHaveText('Revised');
  await closeReader(page);
  await rows.first().press('Control+o');
  await expect(page.locator('.rdr-title')).toHaveText('Revised');
  await closeReader(page);
  await rows.first().press('Control+Backspace');
  await dialog.getByText('Remove', {exact:true}).click();
  await expect(rows).toHaveCount(2);
  await page.keyboard.press('Control+Shift+n');
  await expect(dialog).toContainText('New folder');
  await page.keyboard.press('Escape');
});

test('inspector hands the source to Study and Chats without starting generation', async ({page}) => {
  await materials(page, ['Seminar']);
  await page.locator('.mt-row').click();
  await page.locator('.m50p__acts').getByText('Make cards').click();
  await expect(page.locator('.w51nd__chip')).toContainText('Seminar');
  await page.locator('.w51nd').getByText('Cancel').click();
  await page.locator('[data-rail=materials]').click();
  await page.locator('.mt-row').click();
  await page.locator('.m50p__acts').getByText('Ask').click();
  await expect(page.locator('.cmp')).toBeVisible();
  await expect(page.locator('.cmp__field')).toHaveValue(/Seminar/);
});

test('native picker, local .txt ingest and duplicate opening', async ({page, app, dir}) => {
  await materials(page);
  const local = join(dir, 'field-observation.txt');
  await writeFile(local, 'The garden has four beds.\nThe left bed has mint.', 'utf8');
  // Replace only the blocking OS dialog. Electron still validates the file and
  // passes an opaque selection to the real backend in this disposable process.
  await app.evaluate(({dialog}, file) => {
    dialog.showOpenDialog = async () => ({canceled:false, filePaths:[file]});
  }, local);
  const choose = async () => {
    await page.getByRole('button',{name:'Add material',exact:true}).click();
    await page.locator('[data-act=ai-files]').click();
    await expect(page.locator('.ai-it')).toContainText('field-observation.txt');
  };
  await choose();
  await noWiki(page);
  await page.locator('[data-act=ai-add]').click();
  await expect(page.locator('.mt-row')).toHaveCount(1);
  await page.locator('.it-tray').getByLabel('Close').click();
  await choose();
  // The trusted picker fingerprints DOCX and photos before import. Text is
  // checked in the source service once the selection is committed.
  await noWiki(page);
  await page.locator('[data-act=ai-add]').click();
  await expect(page.locator('.it-tray')).toContainText('Already added');
  await page.locator('.it-tray').getByText('Open').click();
  await expect(page.locator('.r50p__txt').first()).toContainText('garden has four beds');
  await closeReader(page);
  await expect(page.locator('.mt-row')).toHaveCount(1);
});

test('file drop over the library, then inside intake, keeps the files staged', async ({page, dir}) => {
  await materials(page);
  const client = await page.context().newCDPSession(page);
  async function drop(selector: string, file: string) {
    const rect = await page.locator(selector).boundingBox();
    if (!rect) {throw new Error('Missing drop target ' + selector);}
    const path = join(dir, file);
    await writeFile(path, 'Dropped ' + file, 'utf8');
    const data = {items:[], files:[path], dragOperationsMask:1};
    const center = {x:Math.round(rect.x + rect.width/2),y:Math.round(rect.y + rect.height/2)};
    for (const type of ['dragEnter','dragOver','drop'] as const) {
      await client.send('Input.dispatchDragEvent', {type, ...center, data});
    }
  }
  await drop('.mt50w', 'outside.txt');
  await expect(page.locator('.ai-it')).toContainText('outside.txt');
  await drop('.ai-drop', 'inside.txt');
  await expect(page.locator('.ai-it')).toHaveCount(2);
  await expect(page.locator('.ai-it').last()).toContainText('inside.txt');
  await page.locator('.dlg-intake').getByText('Cancel').click();
  await expect(page.locator('.mt-row')).toHaveCount(0);
  // Attach a previously imported source; this must not invoke an agent.
  await drop('.mt50w', 'outside.txt');
  await noWiki(page);
  await page.locator('[data-act=ai-add]').click();
  await expect(page.locator('.mt-row')).toHaveCount(1);
  await page.locator('[data-rail=chats]').click();
  await expect(page.locator('.cmp')).toBeVisible();
  await drop('.cmp', 'outside.txt');
  await expect(page.locator('.cmp-mention')).toContainText('outside');
  await page.locator('.cmp-mention').getByLabel('Remove').click();
  await expect(page.locator('.cmp-mention')).toHaveCount(0);
  await client.detach();
});

studyTest('inspector opens the referring note, deck and quiz', async ({page}) => {
  async function reference(label: string) {
    await page.locator('[data-rail=materials]').click();
    await page.locator('.mt-row').filter({hasText:'Botany notebook'}).click();
    await page.locator('.m50p__refs').getByText(label, {exact:true}).click();
  }
  await reference('Field notes');
  await expect(page.locator('.kb-main')).toContainText('Field notes');
  await reference('Garden cards');
  await expect(page.locator('.sm-cards li')).toHaveCount(6);
  await reference('Garden quiz');
  await expect(page.getByRole('radio',{name:/Red/})).toBeVisible();
});
