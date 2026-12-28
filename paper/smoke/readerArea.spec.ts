import type { Page } from 'playwright';
import { readerTest, expect } from './fixture';
import { showInput } from '../perf/reader';

const title = 'Offline chart document';
const heading = 'Offline sample of a periodic function';

async function selectHeading(page:Page) {
  // reader_seed.chart_file prints the heading at (50,760) on a 640 × 800 pt PDF page.
  const image = page.locator('.r50p__sheet .f52-sel__stage > svg.f52-svg').first();
  await expect(image.locator('image')).toBeAttached();
  await image.evaluate(el => el.scrollIntoView({block:'start'}));
  const box = await image.boundingBox();
  if (!box) {throw new Error('Missing PDF page');}
  await page.mouse.move(box.x + box.width*.035,box.y + box.height*.012);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width*.8,box.y + box.height*.09,{steps:10});
  await page.mouse.up();
  await expect(page.locator('.m52-am')).toBeVisible();
}

readerTest('PDF area keeps its text and page in Ask and supports Undo for save and delete', async ({page,app}) => {
  // Never read or overwrite the user's clipboard. Text extraction, crops and Undo use the local backend.
  await app.evaluate(({clipboard}) => {
    clipboard.writeText = async text => {Object.assign(globalThis,{areaText:text});};
  });
  await showInput(page,title);
  const tools = page.getByRole('toolbar',{name:'Reader tools'});
  await tools.getByLabel('Select an area').click();
  await selectHeading(page);
  const menu = page.locator('.m52-am');
  // The text-region request may finish after the page image, especially on a cold OCR engine.
  await expect.poll(async () => {
    await menu.getByLabel('Copy the text in it').click();
    return app.evaluate(() => {
      const root:object = globalThis;
      return 'areaText' in root && typeof root.areaText === 'string' ? root.areaText : '';
    });
  }, {timeout:60_000,intervals:[300,650,1200,2400]}).toContain(heading);

  const save = menu.getByRole('button',{name:'Save fragment'});
  const clip = page.locator('.f52-side .m52-fr[data-k=area]');
  const undo = page.locator('.toast').getByRole('button',{name:'Undo'});
  await save.click();
  await expect(clip).toContainText(heading);
  await expect(clip.locator('header')).toContainText('p. 1');
  await undo.click();
  await expect(clip).toHaveCount(0);

  await selectHeading(page);
  await save.click();
  await expect(clip).toContainText(heading);
  const crop = clip.locator('svg.f52-svg');
  const bounds = await crop.getAttribute('viewBox');
  if (!bounds) {throw new Error('Missing saved crop coordinates');}
  await clip.getByLabel('Delete').click();
  await expect(clip).toHaveCount(0);
  await expect(page.locator('.toast')).toContainText('deleted');
  await undo.click();
  await expect(clip).toContainText(heading);
  await expect(crop).toHaveAttribute('viewBox',bounds);
  await clip.getByLabel('Show it').click();
  await expect(page.locator('.r50p__sheet .m52-area')).toBeVisible();

  await selectHeading(page);
  await menu.getByRole('button',{name:'Ask',exact:true}).click();
  await expect(page.locator('[data-rail=chats]')).toHaveAttribute('aria-current','page');
  const draft = page.getByRole('textbox',{name:'Message',exact:true});
  await expect(page.locator('.m50-tok[data-type=material]')).toHaveText('@'+title);
  await expect(draft).toHaveValue(/Offline chart document/);
  await expect(draft).toHaveValue(/«p\. 1 · Area \(x, y, w, h\) [^\n]+\nOffline sample of a periodic function»/);
  expect((await draft.inputValue()).match(/p\. 1/g)).toHaveLength(1);
  await expect(draft).not.toHaveValue(/One thousand samples|Raster plot/);
});
