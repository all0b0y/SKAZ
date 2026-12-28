import { expect, studyTest, test } from './fixture';

test('a partially read chapter reopens where it was left and keeps its furthest place out of the catalogue', async ({page}) => {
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
  const view = page.locator('.r50p__view');
  // The furthest place and the last one are separate. Neither is shown as a grade in the list.
  const stored = () => page.evaluate(async title => {
    const reply = await window.skaz.request<{items:Array<{title:string; read:number|null; position:number|null}>}>(
      {method:'GET', path:'/kb/paper/materials', query:{limit:40}});
    if (!reply.ok) {throw new Error(reply.detail);}
    const item = reply.data.items.find(row => row.title === title);
    return {read:Math.round((item?.read ?? 0) / 10) * 10, position:Math.round((item?.position ?? 0) / 10) * 10};
  }, title);
  const wheelTo = async (part:number) => {
    await view.hover();
    await page.mouse.wheel(0, await view.evaluate((el,part) => (el.scrollHeight - el.clientHeight) * part - el.scrollTop, part));
  };
  const place = () => view.evaluate(el => Math.round(el.scrollTop * 10 / (el.scrollHeight - el.clientHeight)) * 10);
  const plainRow = async () => {
    await expect(row).toBeVisible();
    await expect(row).not.toContainText(/Not opened|%/);
  };
  await materials.click();
  await plainRow();
  await row.press('Control+Enter');
  await expect(view.locator('.rdr-title')).toHaveText(title);
  await wheelTo(.6);
  await expect.poll(stored).toEqual({read:60, position:60});
  await wheelTo(.3);
  await expect.poll(stored).toEqual({read:60, position:30});
  await page.getByRole('button', {name:'All materials', exact:true}).click();
  await plainRow();

  await page.reload();
  await expect(page.locator('.kb-app[data-ready=true]')).toBeVisible({timeout:15_000});
  await materials.click();
  await plainRow();
  await row.press('Control+Enter');
  await expect(view.locator('.rdr-title')).toHaveText(title);
  await expect.poll(place).toBe(30);
  expect(await stored()).toEqual({read:60, position:30});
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
