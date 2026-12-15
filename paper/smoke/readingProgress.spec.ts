import { expect, studyTest, test } from './fixture';

test('a partially read chapter keeps its furthest percentage after closing and reloading', async ({page}) => {
  const title = 'Coastal survey';
  await page.evaluate(async title => {
    const text = Array.from({length: 48}, (_, i) =>
      'Station ' + (i + 1) + '. The dunes meet the salt marsh at the northern end of the beach.').join('\n\n');
    const result = await window.skaz.request({method:'POST', path:'/kb/materials/text',
      body:{title, text, folder_id:'fld-inbox', to_wiki:false}});
    if (!result.ok) {throw new Error(result.detail);}
  }, title);

  const materials = page.locator('[data-rail=materials]');
  const row = page.locator('.mt-row').filter({hasText:title});
  const saved = row.locator('.mt-read .tnum');
  await materials.click();
  await expect(row).toContainText('Not opened');
  await row.press('Control+Enter');
  const view = page.locator('.r50p__view');
  await expect(view.locator('.rdr-title')).toHaveText(title);
  await view.evaluate(el => {el.scrollTop = (el.scrollHeight - el.clientHeight) / 2;});
  const progress = page.locator('.r50p__info > div').filter({has:page.getByText('Read', {exact:true})}).locator('dd');
  await expect(progress).toHaveText(/^[1-9]\d?%$/);
  const percent = await progress.innerText();
  await view.evaluate(el => {el.scrollTop = 0;});
  await expect(view.locator('.rdr-read')).toHaveText(percent + ' read');
  await page.getByRole('button', {name:'All materials', exact:true}).click();
  await expect(saved).toHaveText(percent);

  await page.reload();
  await expect(page.locator('.kb-app[data-ready=true]')).toBeVisible({timeout:15_000});
  await materials.click();
  await expect(saved).toHaveText(percent);
  await row.press('Control+Enter');
  await expect(progress).toHaveText(percent);
});

studyTest('renaming a wiki page immediately updates the same reference in the material inspector', async ({page}) => {
  const materials = page.locator('[data-rail=materials]');
  const row = page.locator('.mt-row').filter({hasText:'Botany notebook'});
  const refs = page.locator('.m50p__refs .ref');
  const original = refs.filter({hasText:'Field notes'});
  const renamed = 'Iris field observations';
  await materials.click();
  await row.click();
  await expect(original.locator('.t')).toHaveText('Field notes');
  const materialId = await row.getAttribute('data-id');
  const pageId = await original.getAttribute('data-id');
  if (!materialId || !pageId) {throw new Error('Missing material or wiki page ID');}

  await page.locator('[data-rail=wiki]').click();
  const wikiRow = page.locator('.wk-index tr.row').filter({hasText:'Field notes'});
  await expect(wikiRow).toHaveAttribute('data-id', pageId);
  await wikiRow.click({button:'right'});
  await page.locator('.pop').getByText('Rename', {exact:true}).click();
  const dialog = page.getByRole('dialog', {name:'Rename page'});
  await dialog.getByRole('textbox').fill(renamed);
  await dialog.getByRole('button', {name:'Save'}).click();
  await expect(dialog).toHaveCount(0);

  await materials.click();
  await row.click();
  await expect(page.locator('.m50p__in')).toHaveAttribute('data-id', materialId);
  await expect(refs.filter({hasText:renamed})).toHaveAttribute('data-id', pageId);
  await expect(original).toHaveCount(0);
});
