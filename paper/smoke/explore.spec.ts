import type { Page } from 'playwright';
import { studyTest as test, expect } from './fixture';
import { showMap, showPapers } from './navigate';
import { CHANNELS } from '../../electron/channels';
import type { BridgeRequest, KbFindings } from '../src/types';

declare global {
  var paperExploreWrites: Array<string>;
  var releaseExplorePage: () => void;
}

async function openExplore(page: Page) {
  await page.locator('[data-rail=explore]').click();
  await expect(page.locator('.x-row')).toHaveCount(3);
}

test('origin filters, chart, selection, dismissal and restore', async ({ page }) => {
  await openExplore(page);
  const side = page.locator('.sd-list');
  await side.getByText('Wiki gaps', { exact: true }).click();
  await expect(page.locator('.x-row')).toContainText('Leaf shape');
  await side.getByText('From chats', { exact: true }).click();
  await expect(page.locator('.x-row')).toContainText('Spring flowers');
  await side.getByText('Your search', { exact: true }).click();
  await showMap(page);
  // Clamp original years before 1880, or use the added date on a sparse axis.
  const point = page.locator('.x54-c circle.find');
  await expect(point.locator('title')).toHaveText('Observing Blue light · 1859');
  const x = Number(await point.getAttribute('cx'));
  if (await page.locator('.x54-c').getByText('When you added them').count()) {
    expect(x).toBeGreaterThanOrEqual(46);
    expect(x).toBeLessThanOrEqual(606);
  } else {expect(x).toBe(46);}
  await point.click();
  await expect(page.locator('.x-row.is-open')).toContainText('Field notes about Blue light');
  await expect(page.locator('.x-row.is-open [data-act=x-external]')).toContainText('doi.org');
  await page.locator('.x-row__main').first().click();
  await expect(page.locator('.x-row.is-open')).toHaveCount(0);
  await showPapers(page);
  await side.getByText('All', { exact: true }).click();
  await page.keyboard.press('j');
  await page.keyboard.press('j');
  await expect(page.locator('.x-row.is-open')).toContainText('Spring flowers');
  await page.keyboard.press('k');
  await page.keyboard.press('x');
  await expect(page.locator('.x-row')).toHaveCount(2);
  await expect(page.getByText('Hidden across Explore', { exact: true })).toBeVisible();
  await page.getByText('Undo', { exact: true }).click();
  await expect(page.locator('.x-row')).toHaveCount(3);
  await page.locator('[data-act=x-skip]').first().click();
  await expect(page.locator('.x-row')).toHaveCount(2);
});

test('typed and suggested searches and imports respect science consent', async ({ page }) => {
  await openExplore(page);
  const box = page.getByRole('searchbox');
  await box.fill('Search for a new subject');
  await box.press('Enter');
  await expect(page.getByRole('dialog')).toContainText('Search for a new subject');
  await page.getByText('Cancel', { exact: true }).click();
  // A finished search opens as a thread with its own papers. Repeating it asks for consent again.
  await page.locator('[data-act=x-run]').first().click();
  await expect(page.locator('.x-goal')).toHaveText('Blue light');
  await expect(page.locator('.x-row')).toHaveCount(1);
  await expect(page.locator('.x-row')).toContainText('Observing Blue light');
  await expect(box).toHaveValue('Search for a new subject');
  await page.locator('[data-act=x-again]').click();
  await expect(page.getByRole('dialog')).toContainText('Blue light');
  await page.getByRole('dialog').getByText('Cancel').click();
  await page.locator('.tb-crumb').getByRole('button', {name:'Explore'}).click();
  await expect(page.locator('.x-row')).toHaveCount(3);
  await page.locator('.x-try__b').first().click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.locator('[data-act=x-add]').first().click();
  await page.getByRole('dialog').getByText('Cancel').click();
  await page.keyboard.press('j');
  await page.keyboard.press('a');
  await page.getByRole('dialog').getByText('Cancel').click();
  await expect(page.locator('.x-row')).toHaveCount(3);
});

test('Finder actions, keyboard chart selection and chat attribution', async ({page}) => {
  await openExplore(page);
  const row = page.locator('.x-row__main');
  await row.first().click({modifiers:['ControlOrMeta']});
  await row.nth(1).click({modifiers:['Shift']});
  const actions = page.getByRole('toolbar', {name:'Selection actions'});
  await expect(actions).toContainText('2 selected');
  await actions.getByLabel('Clear selection').click();
  await showMap(page);
  await page.locator('.x54-c circle.find').first().press('Enter');
  await expect(page.locator('.x-row.is-open')).toHaveCount(1);
  await showPapers(page);
  await page.locator('.x-grp[data-g=chat] .x-a').click();
  await expect(page.locator('[data-rail=chats]')).toHaveAttribute('aria-current','page');
});

test('Select all follows Explore cursors without mounting rows and changes only the filtered works', async ({app,page}) => {
  // Repeat the disposable library's own findings through the isolated IPC boundary.
  const source = await page.evaluate(async () => {
    const result = await window.skaz.request<KbFindings>({method:'GET',path:'/kb/explore/findings'});
    if (!result.ok) {throw new Error(result.detail);}
    return result.data;
  });
  await app.evaluate(({ipcMain}, {source,channel}) => {
    const templates = source.groups.flatMap(group => group.findings);
    const search = templates.find(f => f.origin.kind === 'search');
    const chat = templates.find(f => f.origin.kind === 'chat');
    const group = source.groups[0];
    if (!search || !chat || !group) {throw new Error('Missing study findings.');}
    const findings = Array.from({length:90}, (_,i) => {
      const item = i % 3 === 2 ? chat : search;
      return {...item, id:'f'+i, work:{...item.work,id:'w'+(i === 87 ? 0 : i),title:'Finding '+i},
        material_id:i === 88 ? 'already-added' : null};
    });
    const hidden = new Set(['w89']);
    const writes: Array<string> = [];
    Object.assign(globalThis, {paperExploreWrites:writes});
    let incomplete = true;
    let pause = true;
    const accepted = {ok:true,status:200};
    const success = (data:unknown) => ({...accepted,data});
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (_event, input:BridgeRequest) => {
      if (input.path === '/kb/explore/findings') {
        const start = Number(input.query?.cursor ?? 0);
        const end = start + Number(input.query?.limit);
        const active = findings.filter(f => !f.material_id && !hidden.has(f.work.id));
        const chatCount = active.filter(f => f.origin.kind === 'chat').length;
        const batch = findings.slice(start,end).map(f => hidden.has(f.work.id) ? {...f,state:'dismissed'} : f);
        if (start && incomplete) {
          incomplete = false;
          return success({...source,groups:[],next_cursor:String(end)});
        }
        const reply = success({...source,groups:[{...group,findings:batch}],next_cursor:end < findings.length ? String(end) : null,
          origin_counts:{all:active.length,chat:chatCount,search:active.length-chatCount,library:0,wiki_gap:0}});
        if (start && pause) {
          pause = false;
          return new Promise(resolve => {
            Object.assign(globalThis, {releaseExplorePage:() => resolve(reply)});
          });
        }
        return reply;
      }
      const match = input.path.match(/^\/kb\/explore\/findings\/(f\d+)\/(dismiss|restore)$/);
      if (input.method === 'POST' && match) {
        const item = findings.find(f => f.id === match[1]);
        if (!item) {throw new Error('Unknown finding');}
        writes.push(match[2] + ':' + item.work.id);
        if (match[2] === 'dismiss') {hidden.add(item.work.id);} else {hidden.delete(item.work.id);}
        return success(item);
      }
      if (input.path === '/kb/settings/science') {return success({enabled:false});}
      if (input.path === '/kb/explore/map') {return success({worth_closing:[]});}
      if (input.path === '/kb/paper/mentions') {return success({chats:[],pages:[]});}
      if (input.path === '/kb/paper/explore/searches') {return success({items:[],next_id:null});}
      if (input.path === '/kb/materials/by-publication') {return success({materials:[],unknown_date:[],unknown_count:0,next_cursor:null});}
      return {ok:false,status:404,detail:'Outside the offline Explore selection fixture'};
    });
  }, {source,channel:CHANNELS.request});
  const writes = () => app.evaluate(() => globalThis.paperExploreWrites);
  const rows = page.locator('.x-row__main');
  const actions = page.getByRole('toolbar', {name:'Selection actions'});
  const search = page.locator('[data-act=x-show][data-v=search]');
  await page.locator('[data-rail=explore]').click();
  await expect(rows).toHaveCount(36);
  await rows.first().press('ControlOrMeta+a');
  await expect(page.locator('.toast')).toContainText('Could not load all findings');
  await expect(actions).toHaveCount(0);
  expect(await writes()).toEqual([]);
  // Hold a continuation until after Escape. Delete must not fall through
  // to a one-row dismissal while the selection is incomplete.
  await rows.first().press('ControlOrMeta+a');
  await expect.poll(() => app.evaluate(() => 'releaseExplorePage' in globalThis)).toBe(true);
  await page.keyboard.press('Delete');
  await expect(page.locator('.toast')).toContainText('Wait for the selection to finish');
  await page.keyboard.press('Escape');
  await app.evaluate(() => globalThis.releaseExplorePage());
  await expect(actions).toHaveCount(0);
  expect(await writes()).toEqual([]);
  await rows.first().press('ControlOrMeta+a');
  await expect(actions).toContainText('88 selected');
  await expect(rows).toHaveCount(36);
  await page.keyboard.press('Escape');
  await expect(actions).toHaveCount(0);
  await search.click();
  await expect(rows).toHaveCount(24);
  await rows.first().press('ControlOrMeta+a');
  await expect(actions).toContainText('59 selected');
  await expect(rows).toHaveCount(24);
  await expect(page.locator('.x-row[data-id=f87]')).toHaveCount(0);
  await actions.getByText('Add', {exact:true}).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Finding 87');
  await expect(dialog).not.toContainText('Finding 86');
  await dialog.getByText('Cancel').click();
  expect(await writes()).toEqual([]);
  await actions.getByText('Not now').click();
  await expect(search).toHaveAttribute('aria-current','true');
  await expect(rows).toHaveCount(0);
  const works = Array.from({length:87}, (_,i) => i).filter(i => i % 3 !== 2).map(i => 'w'+i);
  expect((await writes()).sort()).toEqual(works.map(id => 'dismiss:'+id).sort());
  await page.getByText('Undo', {exact:true}).click();
  await expect(search).toContainText('59');
  await expect(rows.first()).toBeVisible();
  expect((await writes()).sort()).toEqual(works.flatMap(id => ['dismiss:'+id,'restore:'+id]).sort());

  // Page two must remain mounted while another row is hidden and restored.
  const query = page.getByRole('searchbox', {name:'Find new sources about'});
  await query.fill('unsent words');
  await rows.nth(23).scrollIntoViewIfNeeded();
  const active = page.locator('.x-row[data-id=f52]');
  await active.locator('.x-row__main').click();
  const original = await active.evaluateHandle(element => element);
  const skip = page.locator('.x-row[data-id=f54] [data-act=x-skip]');
  await skip.evaluate(el => el.scrollIntoView({block:'center',behavior:'instant'}));
  await expect(skip).toBeInViewport();
  const scroll = () => page.locator('.x-pg').evaluate(el => el.closest('.pg')?.scrollTop ?? 0);
  const top = await scroll();
  expect(top).toBeGreaterThan(0);
  await skip.click();
  await expect(search).toContainText('58');
  await page.getByText('Undo', {exact:true}).last().click();
  await expect(search).toContainText('59');
  await expect(active).toHaveClass(/is-open/);
  expect(await original.evaluate(el => el.isConnected)).toBe(true);
  expect(await scroll()).toBeGreaterThanOrEqual(top - 80);
  await expect(query).toHaveValue('unsent words');
  await original.dispose();
});

test('ask opens a paper discussion', async ({ page }) => {
  await openExplore(page);
  await page.locator('.x-row__main').first().click();
  await page.locator('.x-row.is-open').getByText('Ask about it').click();
  await expect(page.locator('[data-rail=chats]')).toHaveAttribute('aria-current', 'page');
});

test('import receipts distinguish abstracts and links without contacting a publisher', async ({page,app}) => {
  await openExplore(page);
  // Real Explore rows and storage were loaded by the fixture. Simulate only the
  // service receipts in this disposable process, with external access disabled.
  await app.evaluate(({ipcMain}, request) => {
    ipcMain.removeHandler(request);
    const receipts = ['abstract_only','link_only','pdf'];
    ipcMain.handle(request, (_event, input:BridgeRequest) => {
      if (input.path === '/kb/settings/science' && input.method === 'GET') {
        return {ok:true,status:200,data:{enabled:true}};
      }
      if (input.method === 'POST' && /^\/kb\/explore\/findings\/[^/]+\/materials$/.test(input.path)) {
        return {ok:true,status:200,data:{material_id:'receipt',content:receipts.shift(),importing:false}};
      }
      if (input.path === '/kb/materials/by-publication') {
        return {ok:true,status:200,data:{materials:[],unknown_date:[],unknown_count:0,next_cursor:null}};
      }
      return {ok:false,status:404,detail:'Outside the offline receipt fixture'};
    });
  }, CHANNELS.request);
  for (const [i,label] of ['Added · abstract only','Added · link only','Added'].entries()) {
    const row = page.locator('.x-row').nth(i);
    await row.locator('[data-act=x-add]').click();
    await expect(row.locator('.x-row__acts')).toHaveText(label);
    await expect(page.locator('.toast')).toContainText('Open');
  }
});
