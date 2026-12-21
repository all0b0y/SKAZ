import type { ElectronApplication, Locator, Page } from 'playwright';
import { test, expect } from './fixture';

async function openText(page: Page, title: string, text: string) {
  await page.evaluate(async body => {
    const result = await window.skaz.request({method:'POST', path:'/kb/materials/text',
      body:{...body, folder_id:'fld-inbox', to_wiki:false}});
    if (!result.ok) {throw new Error(result.detail);}
  }, {title,text});
  await page.locator('[data-rail=materials]').click();
  await page.locator('.mt-row').filter({hasText:title}).press('Control+Enter');
}

async function captureCopy(app: ElectronApplication) {
  await app.evaluate(({clipboard}) => {
    clipboard.writeText = async text => { Object.assign(globalThis, {paperCopied:text}); };
  });
  return () => app.evaluate(() => {
    const root:object = globalThis;
    return 'paperCopied' in root && typeof root.paperCopied === 'string' ? root.paperCopied : undefined;
  });
}

// Select from the first to the last matching passage, including partial end words.
async function select(passages: Locator, start = 0, end?: number) {
  await passages.first().scrollIntoViewIfNeeded();
  await passages.evaluateAll((elements, offsets) => {
    const first = elements[0] && document.createTreeWalker(elements[0],NodeFilter.SHOW_TEXT).nextNode();
    const final = elements.at(-1);
    const last = final && document.createTreeWalker(final,NodeFilter.SHOW_TEXT).nextNode();
    if (!first || !last) {throw new Error('Missing passage');}
    const range = document.createRange();
    range.setStart(first, offsets.start);
    range.setEnd(last, offsets.end ?? last.textContent?.length ?? 0);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    elements.at(-1)?.dispatchEvent(new MouseEvent('mouseup', {bubbles:true}));
  }, {start,end});
}

test('copy and restore an annotated passage on the second sheet of an unpaginated text', async ({page,app}) => {
  const copied = await captureCopy(app);
  const title = 'Unpaginated text';
  await openText(page, title, Array.from({length:80}, (_,i) =>
    'Paragraph ' + i + '. The flowering plants need enough sunlight and water to grow and produce new seeds.').join('\n\n'));
  const passage = page.locator('.r50p__sheet[data-page="p. 2"] [data-fragment]').first();
  const tools = page.getByRole('toolbar', {name:'Reader tools'});
  await tools.getByLabel('Select', {exact:true}).click();
  await select(passage);
  await page.locator('.r50-sel').getByLabel('Copy').click();
  await expect.poll(copied).toBe((await passage.innerText()) + ' · p. 2');
  await tools.getByLabel('Underline').click();
  await select(passage);
  await page.locator('.r51-draft').getByLabel('Rose').click();
  await page.locator('.r51-draft').getByText('Keep').click();
  const mark = passage.locator('mark[data-annotation]');
  const row = page.locator('.r50p__ann');
  await expect(row).toContainText('Page 2');
  const id = await mark.getAttribute('data-annotation');
  if (!id) {throw new Error('Missing annotation id');}
  await row.getByText('Add a comment…').click();
  await row.getByLabel('Comment').fill('Revisit this point');
  await row.getByText('Save').click();
  await expect(row).toContainText('Revisit this point');
  await row.hover();
  await row.getByLabel('Delete this highlight').click();
  await expect(row).toHaveCount(0);
  await expect(mark).toHaveCount(0);
  const undo = page.locator('.toast').getByRole('button', {name:'Undo'});
  await undo.click();
  await expect(row).toContainText('Page 2');
  await expect(row).toContainText('Revisit this point');
  await expect(mark).toHaveAttribute('data-annotation',id);
  await expect(mark).toHaveAttribute('data-c','rose');
  await expect(mark).toHaveClass(/r50-ul/);
  await mark.click();
  await page.locator('.r51-hlm').getByLabel('Delete highlight').click();
  await expect(mark).toHaveCount(0);
  await undo.click();
  await expect(mark).toHaveAttribute('data-annotation',id);
  await expect(row).toHaveCount(1);
});

test('one draft spans two passages and keeps exact Unicode offsets for each', async ({page,app}) => {
  const copied = await captureCopy(app);
  await openText(page, 'Two paragraphs', '📖 Prefix. First words.\n\nВторой абзац. More words.');
  const passages = page.locator('.r50p__pages [data-fragment]');
  await expect(passages).toHaveCount(2);
  const choose = () => select(passages, '📖 Prefix. '.length, 'Второй абзац.'.length);
  const tools = page.getByRole('toolbar', {name:'Reader tools'});
  await tools.getByLabel('Select', {exact:true}).click();
  await choose();
  await page.locator('.r50-sel').getByLabel('Copy').click();
  await expect.poll(copied).toMatch(/^First words\.\s+Второй абзац\. · p\. 1$/);
  await tools.getByLabel('Highlight', {exact:true}).click();
  await choose();
  const parts = ['First words.', 'Второй абзац.'];
  await expect(passages.locator('.is-draft')).toHaveText(parts);
  await page.getByLabel("Don't keep").click();
  await expect(passages.locator('mark')).toHaveCount(0);
  await choose();
  await page.locator('.r51-draft').getByText('Keep').click();
  await expect(passages.locator('mark[data-annotation]')).toHaveText(parts);
  await expect(page.locator('.r50p__ann')).toHaveCount(2);
  await tools.getByLabel('All materials').click();
  await page.locator('.mt-row').filter({hasText:'Two paragraphs'}).press('Control+Enter');
  await expect(passages.locator('mark[data-annotation]')).toHaveText(parts);
});

test('formatted text offers Copy and Ask without creating a partial highlight', async ({page,app}) => {
  const copied = await captureCopy(app);
  await openText(page, 'Geometry', 'Plain introduction.\n\nDistance result $$x^2 + y^2 = z^2$$');
  const block = page.locator('.r50p__txt .kb-md');
  await expect(block.locator('.paper-math')).toBeVisible();
  const choose = () => select(block, 0, 'Distance result'.length);
  await select(page.locator('.r50p__txt [data-fragment]'), 0, 'Distance result'.length);
  const menu = page.locator('.r50-sel');
  await expect(menu.locator('button')).toHaveCount(2);
  await expect(menu.getByRole('button',{name:'Ask'})).toBeVisible();
  await expect(menu.getByText('Keep')).toHaveCount(0);
  await menu.getByLabel('Copy').click();
  await expect.poll(copied).toMatch(/^Plain introduction\.\s+Distance result · p\. 1$/);
  await choose();
  await expect(menu.locator('button')).toHaveCount(2);
  await expect(menu.getByRole('button',{name:'Ask'})).toBeVisible();
  await expect(menu.getByText('Keep')).toHaveCount(0);
  await menu.getByLabel('Copy').click();
  await expect.poll(copied).toBe('Distance result · p. 1');
  await expect(page.locator('.r50p__ann')).toHaveCount(0);
  await choose();
  await menu.getByText('Ask').click();
  await expect(page.locator('.kb-main')).toContainText('Geometry');
  await expect(page.locator('.m50-tok[data-type=material]')).toHaveText('@Geometry');
  await expect(page.getByRole('textbox',{name:'Message',exact:true})).toHaveValue(/«p\. 1\nDistance result»/);
});
