import { expect, test } from './fixture';
import { filterYears } from './showPublications';

test('J4 · year, kind and undated filters also scope Select All beyond the 40 + 80 cursor', async ({page}) => {
  test.setTimeout(90_000);
  await page.evaluate(async () => {
    for (let i=0; i<123; i++) {
      const title = i < 121 ? 'Field ' + String(i).padStart(3,'0') : i === 121 ? 'In scope' : 'Out of scope';
      const result = await window.skaz.request<{material:{id:string}}>({
        method:'POST', path:'/kb/materials/text', body:{title,text:title + ' reading notes',folder_id:'fld-inbox',to_wiki:false},
      });
      if (!result.ok) {throw new Error(result.detail);}
      if (i < 121) {continue;}
      const dated = await window.skaz.request({
        method:'PUT', path:'/kb/materials/' + result.data.material.id + '/publication', body:{year:i === 121 ? 2022 : 2014},
      });
      if (!dated.ok) {throw new Error(dated.detail);}
    }
  });
  await page.locator('[data-rail=materials]').click();
  const rows = page.locator('.mt-row');
  const years = page.getByRole('button',{name:'Filter by year'});
  const toggle = page.getByRole('switch',{name:'Include materials without a date'});
  const bar = page.getByRole('toolbar',{name:'Selection actions'});
  await expect(rows).toHaveCount(40);
  const table = await page.locator('.m50pg').elementHandle();
  await filterYears(page);
  await expect(years).toHaveText('2020–2026');
  await expect(toggle).toBeChecked();
  await expect(page.locator('.m54-years')).toContainText('Include 121 without a date');
  await expect(rows).toHaveCount(40);
  await rows.first().press('ControlOrMeta+a');
  await expect(bar).toContainText('122 selected');
  await toggle.click();
  await expect(bar).toHaveCount(0);
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('In scope');
  await page.getByLabel('Shelf',{exact:true}).click();
  await expect(page.locator('.m50s__it[data-id] .m50s__b')).toHaveCount(1);
  await expect(page.locator('.m50s__add .m50s__b')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Add material',exact:true})).toHaveCount(1);
  await page.getByLabel('List',{exact:true}).click();
  await toggle.click();
  await expect(rows).toHaveCount(40);
  await rows.last().scrollIntoViewIfNeeded();
  await expect(rows).toHaveCount(80);
  expect(await table?.evaluate(node=>node.isConnected)).toBe(true);
  const search = page.getByLabel('Search materials');
  await search.fill('Field 02');
  await expect(rows).toHaveCount(10);
  await expect(page.locator('.m54-years')).toContainText('Include 10 without a date');
  const kind = page.getByRole('button',{name:'Kind',exact:true});
  await kind.click();
  await page.getByRole('option',{name:'PDF',exact:true}).click();
  await expect(rows).toHaveCount(0);
  await expect(page.locator('.m54-years')).toContainText('Include 0 without a date');
  await kind.click();
  await page.getByRole('option',{name:'Notes',exact:true}).click();
  await expect(rows).toHaveCount(10);
  await toggle.click();
  await expect(rows).toHaveCount(0);
  await years.click();
  await page.getByRole('dialog',{name:'Filter by year'}).getByText('Clear',{exact:true}).click();
  await expect(toggle).toHaveCount(0);
  await expect(kind).toHaveText('Notes');
  await expect(search).toHaveValue('Field 02');
  await expect(rows).toHaveCount(10);
  await search.fill('scope');
  await expect(rows).toHaveCount(2);
});
