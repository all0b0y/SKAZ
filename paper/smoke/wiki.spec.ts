import type { Page } from 'playwright';
import { test, expect, studyTest, readerTest } from './fixture';

async function open(page: Page, count = 0) {
  if (count) {await page.evaluate(async n => {
    for (let i = 0; i < n; ++i) {
      const title = 'Chapter ' + String(i).padStart(3, '0');
      const body = i ? title + ' content' : 'Unique bluebells';
      const result = await window.skaz.request({method:'POST', path:'/kb/wiki/paper/note', body:{ title, body }});
      if (!result.ok) {throw new Error(result.detail);}
    }
  }, count);}
  await page.locator('[data-rail=wiki]').click();
  await expect(page.locator('.wk-index')).toBeVisible();
  await expect(page.locator('#wk-list .sd-row .n').first()).toHaveText(String(count));
}

test('write and revise a wiki note, restore from history, make cards and remove with preview', async ({page}) => {
  await open(page);
  const create = page.getByRole('button', {name:'New page'});
  await create.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Save note')).toBeDisabled();
  await dialog.getByText('Cancel').click();
  await create.click();
  const title = 'Chapter seven & eight';
  await dialog.getByLabel('Title').fill(title);
  await dialog.getByLabel('Note').fill('Old sentence.\n\nSecond paragraph.');
  await dialog.getByLabel('Note').press('Control+Enter');
  const view = page.locator('.wk-page');
  await expect(view.locator('.pg-title')).toHaveText(title);
  await expect(view.locator('.pg-title i')).toHaveCount(0);
  const note = view.locator('.w51-note__t');
  await expect(note.locator('p')).toHaveCount(2);
  await view.getByText('Edit note', {exact:true}).click();
  const field = view.getByLabel('Your note');
  await field.fill('Temporary');
  await field.press('Escape');
  await expect(note).toContainText('Old sentence.');
  await view.getByText('Edit', {exact:true}).click();
  await field.fill('Revised sentence.');
  await field.press('Control+Enter');
  await expect(note).toHaveText('Revised sentence.');
  await view.getByRole('button', {name:'History'}).click();
  await dialog.getByRole('radio', {name:'Agent'}).click();
  await dialog.getByRole('radio', {name:'You'}).click();
  await expect(dialog.locator('.w51h__diff ins')).toContainText('Revised');
  await dialog.getByRole('radio', {name:'All'}).click();
  await dialog.getByRole('option').nth(1).click();
  await dialog.getByText('Restore this version').click();
  await expect(note).toContainText('Old sentence.');
  await view.getByRole('button', {name:'Make cards'}).click();
  await expect(page.locator('.w51nd')).toContainText(title);
  await page.keyboard.press('Escape');
  const remove = view.getByRole('button', {name:'Delete note'});
  await remove.click();
  await expect(dialog.locator('.w51d')).toContainText('Your note and its history');
  await dialog.getByText('Cancel').click();
  await remove.click();
  await dialog.getByRole('button', {name:'Delete note'}).click();
  await expect(page.locator('.wk-index .row')).toHaveCount(0);
  await expect(page.locator('#wk-list .sd-row .n').first()).toHaveText('0');
});

test('filter on the server, incrementally load both lists, rename, preview and select ranges', async ({page, app}) => {
  await app.evaluate(({clipboard}) => {
    clipboard.writeText = async text => { Object.assign(globalThis, {paperCopied:text}); };
  });
  await open(page, 54);
  const rows = page.locator('.wk-index tr.row');
  await page.getByRole('tab', {name:/^Concepts/}).click();
  await expect(rows).toHaveCount(0);
  await page.getByRole('tab', {name:/^Notes/}).click();
  await expect(rows.first()).toContainText('Chapter 000');
  const bar = page.getByRole('toolbar', {name:'Selection actions'});
  const side = page.locator('#wk-list');
  const expected = Array.from({length:54}, (_,i) => 'Chapter ' + String(i).padStart(3,'0'));
  await rows.first().press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+c');
  await expect(bar).toContainText('54 selected');
  await expect.poll(() => app.evaluate(() => {
    const root:object = globalThis;
    return 'paperCopied' in root ? root.paperCopied : undefined;
  })).toBe(expected.join('\n'));
  await expect(rows).toHaveCount(50);
  await rows.first().press('Delete');
  await page.getByRole('dialog',{name:'Delete 54 pages?'}).getByText('Cancel').click();
  await side.locator('[data-row]').first().press('ControlOrMeta+a');
  await expect(bar).toHaveCount(1);
  await expect(bar).toContainText('54 selected');
  await expect(page.locator('.wk-index tr.row[aria-selected=true]')).toHaveCount(0);
  await expect(side.locator('[data-row][aria-selected=true]')).toHaveCount(50);
  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);
  await page.locator('.kb-main .pg').evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(rows).toHaveCount(54);
  await side.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(side.locator('[data-row]')).toHaveCount(54);
  const search = page.getByLabel('Search wiki');
  await search.fill('bluebells');
  await expect(side.locator('[data-row]')).toHaveCount(1);
  await side.locator('[data-row]').press('Space');
  await expect(page.locator('.as-body')).toContainText('Unique bluebells');
  await page.locator('.as-body').getByText('Open page').click();
  await expect(page.locator('.wk-page')).toContainText('Chapter 000');
  await page.locator('.tb-crumb').getByRole('button', {name:'Wiki'}).click();
  await search.fill('');
  await rows.first().click({button:'right'});
  await page.locator('.pop').getByText('Rename').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox').fill('A renamed chapter');
  await dialog.getByRole('button', {name:'Save'}).click();
  await expect(rows.first()).toContainText('A renamed chapter');
  await rows.first().click({modifiers:['ControlOrMeta']});
  await rows.nth(2).click({modifiers:['Shift']});
  await expect(bar).toContainText('3 selected');
  await bar.getByText('Copy').click();
  await expect.poll(() => app.evaluate(() => {
    const root:object = globalThis;
    return 'paperCopied' in root && typeof root.paperCopied === 'string' ? root.paperCopied : undefined;
  })).toBe('A renamed chapter\nChapter 001\nChapter 002');
  await bar.getByText('Delete').click();
  await dialog.getByRole('button', {name:'Delete pages'}).click();
  await expect(side.locator('.sd-row .n').first()).toHaveText('51');
  await expect(rows.first()).toContainText('Chapter 003');
});

studyTest('open cited claim, source and backlink without leaving the local library', async ({page}) => {
  await page.locator('[data-rail=wiki]').click();
  await expect(page.locator('.tb-meta > span')).toHaveText(['1 page', '1 citation', '0 disputed claims']);
  await page.locator('.wk-index').getByText('Field notes', {exact:true}).click();
  const view = page.locator('.wk-page');
  await view.getByText('Write', {exact:true}).click();
  await view.getByLabel('My note').fill('First observation');
  await view.getByText('Save', {exact:true}).click();
  await expect(view.locator('.w51-note__t')).toHaveText('First observation');
  await view.locator('.wk-facts').getByLabel('Source 1').click();
  await expect(page.locator('.s54-txt .is-cited')).toContainText('iris');
  await page.locator('.as-head').getByLabel('Close').click();
  await view.locator('.wk-body').getByLabel('Source 1').click();
  await page.locator('.s54-foot').getByText('Open material').click();
  await expect(page.locator('.rdr-title')).toHaveText('Botany notebook');
  await page.locator('.r50p__cited').getByText('Field notes').click();
  await view.getByText('Botany notebook', {exact:true}).click();
  await expect(page.locator('.r50p__txt')).toContainText('iris');
});

readerTest('accept or keep the wording, preserve links and compare cited claims', async ({page}) => {
  await page.locator('[data-rail=wiki]').click();
  const entry = page.locator('.wk-index [data-row]').filter({hasText:'Periodic motion'});
  await expect(entry.locator('.wk-pend')).toHaveText('change suggested');
  await entry.click();
  const banner = page.locator('.wk-fix');
  await expect(banner).toHaveCount(2);
  await banner.first().locator('.wk-fix__line').click();
  await banner.first().locator('.wk-fix__line').click();
  await banner.first().locator('.wk-fix__line').click();
  await banner.first().getByText('Keep mine').click();
  await expect(banner).toHaveCount(1);
  await banner.locator('.wk-fix__line').click();
  await banner.getByText('Use this sentence').click();
  await expect(banner).toHaveCount(0);
  await expect(page.locator('.wk-body')).toContainText('Sample 2 measured 9 cycles in one second.');
  await expect(page.locator('.wk-body')).toContainText('Sample 1 covered 8 repetitions.');
  await expect(page.locator('.wk-bar')).toHaveCount(2);
  await page.locator('.wk-agree tr.row').first().press('Enter');
  await expect(page.locator('.s54-txt .is-cited mark')).toContainText('cycles per second');
  await page.locator('.as-head').getByLabel('Close').click();
  await page.locator('.wk-refs').getByText('Frequency', {exact:true}).click();
  await page.locator('.wk-refs').getByText('Periodic motion', {exact:true}).click();
  await expect(banner).toHaveCount(0);
  await page.locator('.wk-refs').getByText('Compare intervals', {exact:true}).click();
  await expect(page.locator('.wk-page')).toHaveCount(0);
});
