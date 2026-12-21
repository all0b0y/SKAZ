import type { Locator, Page } from 'playwright';
import { test, readerTest, expect } from './fixture';
import { showInput } from '../perf/reader';

async function selectPassage(node: Locator) {
  await node.scrollIntoViewIfNeeded();
  await node.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    el.dispatchEvent(new MouseEvent('mouseup', {bubbles:true}));
  });
}

async function draw(page: Page, target: Locator) {
  const box = await target.boundingBox();
  if (!box) {throw new Error('Missing image');}
  await page.mouse.move(box.x + box.width*.25, box.y + box.height*.25);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width*.65, box.y + box.height*.65, {steps:10});
  await page.mouse.up();
}

test('article tools, highlight drafts, colours, saved comments and Unicode quotes', async ({page, app}) => {
  await app.evaluate(({clipboard}) => {
    clipboard.writeText = async text => { Object.assign(globalThis, {paperCopied:text}); };
  });
  const title = 'Passages';
  const text = '📖 A local chapter.\n\nВторой абзац.';
  await page.evaluate(async body => {
    const result = await window.skaz.request({method:'POST', path:'/kb/materials/text',
      body:{...body, folder_id:'fld-inbox', to_wiki:false}});
    if (!result.ok) {throw new Error(result.detail);}
  }, {title,text});
  await page.locator('[data-rail=materials]').click();
  const open = () => page.locator('.mt-row').filter({hasText:title}).press('Control+Enter');
  await open();
  const tools = page.getByRole('toolbar', {name:'Reader tools'});
  await tools.getByLabel('Zoom in').click();
  await expect(tools).toContainText('110%');
  await tools.getByLabel('Zoom out').click();
  for (const name of ['Info', 'Annotations']) {
    await tools.getByLabel(name, {exact:true}).click();
    await expect(tools.getByLabel(name, {exact:true})).toHaveAttribute('aria-pressed','false');
    await tools.getByLabel(name, {exact:true}).click();
  }
  await tools.getByLabel('Bookmark page').click();
  await expect(tools.getByLabel('Remove bookmark')).toHaveAttribute('aria-pressed','true');
  await page.getByRole('tab', {name:'Outline'}).click();
  await page.locator('.r50-toc button').first().click();
  await expect(page.locator('.r50p__sheet').first()).toBeFocused();
  await page.getByRole('tab', {name:'Annotations'}).click();
  await tools.getByLabel('Colour').click();
  await page.getByRole('radio', {name:'Green'}).click();
  const first = page.locator('[data-fragment]').first();
  await selectPassage(first);
  await expect(first.locator('.is-draft')).toHaveAttribute('data-c','green');
  await page.getByLabel("Don't keep").click();
  await expect(first.locator('mark')).toHaveCount(0);
  await tools.getByLabel('Underline').click();
  await selectPassage(first);
  const draft = page.locator('.r51-draft');
  await draft.getByLabel('Rose').click();
  await draft.getByText('Keep').click();
  const mark = first.locator('mark[data-annotation]');
  await expect(mark).toHaveAttribute('data-c','rose');
  await expect(mark).toHaveClass(/r50-ul/);
  await mark.click();
  await page.locator('.r51-hlm').getByLabel('Blue').click();
  await expect(mark).toHaveAttribute('data-c','blue');
  await mark.click();
  await page.locator('.r51-hlm').getByLabel('Comment').click();
  const form = page.locator('.r50p__ann');
  await form.getByLabel('Comment').fill('Review again');
  await form.getByText('Save').click();
  await expect(form).toContainText('Review again');
  await page.getByLabel('Only violet').click();
  await expect(form).toHaveCount(0);
  await page.getByLabel('Only violet').click();
  await form.getByLabel('Show in the text').click();
  await tools.getByLabel('All materials').click();
  await open();
  await expect(form).toContainText('Review again');
  await expect(tools.getByLabel('Remove bookmark')).toBeVisible();
  await page.locator('.f52-side').getByRole('button',{name:'p. 1',exact:true}).click();
  await expect(first).toBeFocused();
  await tools.getByLabel('Remove bookmark').click();
  await expect(tools.getByLabel('Bookmark page')).toBeVisible();
  await form.getByText('Review again').click();
  await form.getByText('Cancel').click();
  await mark.click();
  await page.getByLabel('Delete highlight').click();
  await expect(form).toHaveCount(0);
  await tools.getByLabel('Select', {exact:true}).click();
  await selectPassage(first);
  await page.locator('.r50-sel').getByLabel('Copy').click();
  await expect.poll(() => app.evaluate(() => {
    const root:object = globalThis;
    return 'paperCopied' in root && typeof root.paperCopied === 'string' ? root.paperCopied : undefined;
  })).toContain('local chapter');
  await tools.getByLabel('Note', {exact:true}).click();
  await selectPassage(first);
  await page.locator('.r50-sel').getByLabel('Note').click();
  await form.getByLabel('Comment').press('Escape');
  await form.hover();
  await form.getByLabel('Delete this highlight').click();
  await expect(first.locator('mark')).toHaveCount(0);
  await tools.getByLabel('Highlight', {exact:true}).click();
  await selectPassage(first);
  await page.locator('.r51-draft').getByText('Keep').click();
  await mark.click();
  await page.locator('.r51-hlm').getByLabel('Ask about it').click();
  await expect(page.locator('.r50p__pages')).toHaveCount(0);
  await expect(page.locator('.kb-main')).toContainText(title);
});

readerTest('compare a vector plot, inspect and copy the data, save a figure and a cropped image', async ({page, app}) => {
  await app.evaluate(({clipboard}) => {
    clipboard.writeText = async text => { Object.assign(globalThis, {paperCopied:text}); };
  });
  await showInput(page, 'Offline chart document');
  const graph = page.locator('.f52[data-source=vector]');
  await graph.getByText('Redrawn').click();
  await expect(graph.locator('.f52__r svg')).toHaveAttribute('data-points','1000');
  await graph.getByText('Compare').click();
  await graph.getByLabel('Drag to compare').press('ArrowRight');
  await expect(graph).toHaveAttribute('style', /55%/);
  await graph.getByText('Original').click();
  await graph.getByLabel('The numbers').click();
  const detail = page.locator('.f52d');
  await expect(detail.locator('tbody tr')).toHaveCount(50);
  await detail.locator('.tbl-wrap').evaluate(el => {el.scrollTop = el.scrollHeight;});
  await expect(detail.locator('tbody tr')).toHaveCount(100);
  await detail.getByText('Copy as table').click();
  await expect.poll(() => app.evaluate(() => {
    const root:object = globalThis;
    return 'paperCopied' in root && typeof root.paperCopied === 'string' ? root.paperCopied : undefined;
  })).toContain('Series 1');
  await detail.getByText('Save figure').click();
  const clip = page.locator('.m52-fr');
  await expect(clip).toHaveCount(1);
  await clip.getByLabel('Show it').click();
  await clip.getByLabel('Delete').click();
  await expect(clip).toHaveCount(0);
  const article = page.getByRole('toolbar', {name:'Reader tools'});
  await article.getByLabel('Select an area').click();
  const original = page.locator('.r50p__sheet .f52-sel__stage').first();
  await expect(original.locator('svg image')).toBeAttached();
  await draw(page, original);
  await page.getByText('Redraw chart', {exact:true}).click();
  await expect(detail.locator('svg[data-points]')).toHaveAttribute('data-points','1000');
  await detail.getByLabel('Close').click();
  await draw(page, original);
  await page.getByText('Save fragment', {exact:true}).click();
  await expect(clip).toHaveCount(1);
  await article.getByLabel('Select', {exact:true}).click();
  await clip.getByLabel('Show it').click();
  await expect(original.locator('.m52-area')).toBeVisible();
  await clip.getByLabel('Delete').click();
  await expect(clip).toHaveCount(0);
  await page.getByLabel('All materials', {exact:true}).click();
  await showInput(page, 'Offline chart image');
  const tools = page.getByRole('toolbar', {name:'Viewer tools'});
  await tools.getByLabel('Zoom in').click();
  await tools.getByLabel('Zoom out').click();
  const photo = page.locator('.m52i__img img');
  await expect.poll(()=>photo.evaluate(node=>{const img=node.closest('img');return !!img?.complete && img.naturalWidth>0;})).toBe(true);
  for (const label of ['Rotate left','Rotate right','Flip horizontal','Flip vertical']) {
    const button = tools.getByLabel(label,{exact:true});
    await button.click();
    if (label.startsWith('Flip')) {await expect(button).toHaveAttribute('aria-pressed','true');}
  }
  await expect(tools.getByLabel('Reset orientation')).toBeVisible();
  await tools.getByLabel('Reset orientation').click();
  await expect(tools.getByLabel('Reset orientation')).toHaveCount(0);
  await tools.getByText('Fit').click();
  await tools.getByLabel('Show the text SKAZ found').click();
  await tools.getByLabel('Select text').click();
  await tools.getByLabel('Select an area').click();
  await draw(page, photo);
  await page.getByLabel('Clear the area').click();
  await draw(page, photo);
  await page.getByText('Save fragment', {exact:true}).click();
  await page.getByRole('tab', {name:/Fragments/}).click();
  await clip.getByLabel('Show it').click();
  await expect(page.locator('.m52i__img .m52-area')).toBeVisible();
  await clip.getByLabel('Delete').click();
  await expect(clip).toHaveCount(0);
  // The scan has no indexed passages. No automatic drafting job can be started for this input.
  const scan = page.locator('.m52');
  const passages = await scan.evaluate(async root => {
    const r = await window.skaz.request({method:'GET',path:'/kb/materials/' + root.getAttribute('data-id')});
    if (!r.ok) {throw new Error(r.detail);}
    const data:unknown = r.data;
    return typeof data === 'object' && data && 'fragment_count' in data ? data.fragment_count : undefined;
  });
  expect(passages).toBe(0);
  await tools.getByText('Create note').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('No passages to draft from');
  await expect(dialog.getByLabel('Title')).toBeEditable();
  await expect(dialog.getByLabel('Note')).toBeEditable();
  await expect(dialog.getByText('Generate draft')).toHaveCount(0);
  await dialog.getByText('Discard').click();
  await tools.getByText('Create note').click();
  await dialog.getByLabel('Title').fill('About the curve');
  await dialog.getByLabel('Note').fill('Measure July against April.');
  await dialog.getByText('Save note').click();
  await page.locator('.toast').getByText('Open').click();
  await expect(page.locator('.wk-page .pg-title')).toHaveText('About the curve');
  await expect(page.locator('.wk-page tbody')).toContainText('Offline chart image');
});

readerTest('local playback, seek, keyboard shortcuts, transcript and replay a queue of moments', async ({page}) => {
  await showInput(page, 'Offline two hour video');
  const media = page.locator('video');
  await expect.poll(() => media.evaluate(el => el.closest('video')?.duration)).toBe(7200);
  await expect.poll(() => media.evaluate(el => el.closest('video')?.videoWidth)).toBe(96);
  const player = page.locator('.m52[data-kind=video]');
  await expect(player.locator('.m52v__frame > *')).toHaveCount(1);
  await expect(player.locator('.m52v__frame > video[controls]')).toBeVisible();
  await expect(player.locator('.m52v__ctl, .m52v__cc')).toHaveCount(0);
  const moment = player.getByRole('button', {name:'Moment',exact:true});
  await expect(player.locator('.m52v__frame + .m52v__row button')).toHaveCount(1);
  await media.evaluate(el => {const v = el.closest('video'); if (v) {v.currentTime = 201;}});
  await expect(player.locator('.m52v__time')).toHaveText('03:21');
  await page.keyboard.press('m');
  await expect(player.locator('.m52-mo__r')).toHaveText('03:16–03:46');
  await page.keyboard.press('Escape');
  await expect(player.getByRole('tab',{name:'Transcript'})).toHaveAttribute('aria-selected','true');
  await player.locator('.m52t__t').first().click();
  await expect(player).toHaveAttribute('data-playing','true');
  await media.evaluate(el => el.closest('video')?.pause());
  await expect(player).not.toHaveAttribute('data-playing','true');
  await page.getByLabel('Side panel').click();
  await page.getByLabel('Side panel').click();
  await page.getByRole('tab', {name:'Chapters'}).click();
  await page.locator('.r50-toc button').nth(3).click();
  await expect.poll(() => media.evaluate(el => el.closest('video')?.currentTime)).toBeGreaterThanOrEqual(1800);
  await page.keyboard.press('m');
  await page.locator('.m52-mo').getByText('Cancel').click();
  await moment.click();
  const popup = page.locator('.m52-mo');
  await popup.getByLabel('Title').fill('Chosen segment');
  await popup.getByLabel('Note').fill('Test comment');
  await popup.getByLabel('5 s earlier').first().click();
  await popup.getByLabel('5 s later').last().click();
  await popup.getByText('Save moment').click();
  await page.getByRole('tab', {name:/Moments/}).click();
  await expect(page.locator('[data-n=mo]')).toHaveText('120');
  await page.locator('.m52-fr').first().getByLabel('Show it').click();
  await expect.poll(() => media.evaluate(el => el.closest('video')?.currentTime)).toBeLessThan(72);
  await page.getByText('Replay moments').click();
  await expect(player.locator('.m52v__frame > *')).toHaveCount(1);
  await page.locator('.m52v__q').getByText('Next').click();
  await expect(page.locator('.m52v__q')).toContainText('Moment 2');
  await page.locator('.m52v__q').getByText('Stop').click();
  await page.locator('.m52-fr').first().getByLabel('Delete').click();
  await expect(page.locator('[data-n=mo]')).toHaveText('119');
  const undo = page.locator('.toast').getByText('Undo');
  await undo.click();
  await expect(page.locator('[data-n=mo]')).toHaveText('120');
  await expect(page.locator('.m52-fr').first().locator('b')).toHaveText('Minute 1');
  await page.locator('.m52-fr').first().getByLabel('Delete').click();
  await expect(page.locator('[data-n=mo]')).toHaveText('119');
  await page.getByRole('tab', {name:'Transcript'}).click();
  await page.getByLabel('Follow the video').uncheck();
  await page.getByRole('tab', {name:'Chapters'}).click();
  await page.getByRole('tab', {name:'Transcript'}).click();
  await expect(page.getByLabel('Follow the video')).not.toBeChecked();
  await selectPassage(page.locator('.m52t__x').first());
  await page.getByText('Save as moment').click();
  await expect(page.locator('[data-n=mo]')).toHaveText('120');
  await undo.click();
  await expect(page.locator('[data-n=mo]')).toHaveText('119');
  await media.evaluate(el => {const v = el.closest('video'); if (v) {v.currentTime = 5400;}});
  await expect(player.locator('.m52v__time')).toHaveText('1:30:00');
  await page.getByLabel('Follow the video').check();
  await expect(page.locator('.m52t [data-on]')).toBeInViewport();
  await expect(page.locator('.m52t [data-on]')).toContainText('1:30:00');
});


readerTest('WAV with synthetic transcript opens in reading mode and retains source timestamps',async ({page})=>{
  await showInput(page,'Offline two hour recording');
  const view = page.locator('.r50p__pages');
  await expect(view).toBeVisible();
  await expect(view.locator('[data-fragment]').first()).toContainText('Sample passage number 1.');
  await expect(view.locator('.rdr-time').first()).toContainText('00:00');
  await expect(view.locator('.rdr-time').nth(1)).toContainText('00:06');
  await expect(page.locator('video,audio,iframe')).toHaveCount(0);
});
