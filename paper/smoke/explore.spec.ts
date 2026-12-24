import type { Page } from 'playwright';
import { studyTest as test, expect } from './fixture';
import { openFoundByChats } from './navigate';
import { CHANNELS } from '../../electron/channels';
import type { BridgeRequest, KbFindings, KbTopicPage, KbTopics } from '../src/types';

declare global {
  var paperExploreWrites: Array<string>;
  var releaseExplorePage: () => void;
}

const topics = (page: Page) => page.locator('.sd-list .x-tr');
const topic = (page: Page, title: string) => topics(page).filter({ hasText: title });
/** The seeded library has two searches with a topic each, and three papers that a chat found. */
async function openExplore(page: Page) {
  await page.locator('[data-rail=explore]').click();
  await expect(topics(page)).toHaveCount(2);
  await expect(page.locator('.x-hero')).toBeVisible();
}
async function openTopic(page: Page, title: string) {
  await topic(page, title).click();
  await expect(page.locator('.tp')).toBeVisible();
}
async function openOutside(page: Page) {
  await openFoundByChats(page);
  await expect(page.locator('.x-row')).toHaveCount(3);
}
async function choose(page: Page, action: string) {
  await page.locator('.tp-bar').getByRole('button', { name: 'More' }).click();
  await page.getByRole('menu', { name: 'Topic actions' }).getByRole('menuitem', { name: action, exact: true }).click();
}
const read = <T, >(page: Page, path: string) => page.evaluate(async where => {
  const reply = await window.skaz.request<T>({ method: 'GET', path: where });
  if (!reply.ok) {throw new Error(reply.detail);}
  return reply.data;
}, path);
const pageOf = async (page: Page, title: string) => {
  const { items } = await read<KbTopics>(page, '/kb/explore/topics');
  const found = items.find(item => item.title === title);
  if (!found) {throw new Error('No topic called ' + title);}
  return read<KbTopicPage>(page, '/kb/explore/topics/' + found.id);
};

test('the entrance shows the agent, its topics and the numbers, and a topic opens at its papers', async ({ page }) => {
  await openExplore(page);
  await expect(page.locator('.x-bn')).toContainText('2 new papers in 2 topics', { useInnerText: true });
  await expect(page.locator('.x-yc button.x-dot')).toHaveCount(2);
  await expect(topic(page, 'Blue light').locator('.due')).toHaveText('1');
  await openTopic(page, 'Blue light');
  await expect(page.locator('.tb-crumb')).toContainText('Blue light');
  await expect(page.locator('.x-main')).toContainText('Observing Blue light');
  await expect(page.locator('.x-main')).toContainText('Field notes about Blue light.');
  // Seen papers stop being new, and the topic keeps its place under the pointer.
  await expect(topic(page, 'Blue light').locator('.due')).toHaveCount(0);
  await expect.poll(async () => (await pageOf(page, 'Blue light')).topic.counts).toMatchObject({ new: 0, seen: 1 });
  await page.locator('.x-back').click();
  await expect(page.locator('.x-hero')).toBeVisible();
  // A dot of the chart opens the paper itself.
  await page.locator('.x-yc button.x-dot[aria-label="Observing Leaf shape"]').click();
  await expect(page.locator('.tp-pane h2')).toHaveText('Observing Leaf shape');
});

test('a paper opens beside the conversation, prepares a question, is set aside and comes back', async ({ page }) => {
  await openExplore(page);
  await openTopic(page, 'Blue light');
  await page.locator('.x-main__t').click();
  const pane = page.locator('.tp-pane');
  await expect(pane.locator('h2')).toHaveText('Observing Blue light');
  await expect(pane.locator('[data-act=x-external]')).toContainText('doi.org');
  await pane.locator('[data-act=x-ask]').first().click();
  const field = page.locator('.tp-chat textarea.cmp__field');
  await expect(field).toHaveValue(/Observing Blue light/);
  // A question is never sent for the user.
  await expect(page.locator('.tp-chat .turn')).toHaveCount(0);
  await field.fill('');
  await pane.locator('[data-act=x-skip]').click();
  await expect(page.locator('.toast')).toContainText('Set aside');
  await expect(page.locator('.x-main')).toHaveCount(0);
  await expect(page.locator('.x-find')).toContainText('You decided about every paper');
  await page.locator('.toast').getByText('Undo').click();
  await expect(page.locator('.x-main')).toContainText('Observing Blue light');
  await page.locator('.x-main p').click();
  await page.keyboard.press('Escape');
  await expect(pane).toHaveCount(0);
});

test('searches and imports start only after the user allows the catalogues', async ({ page }) => {
  await openExplore(page);
  const field = page.locator('.x-hero textarea.cmp__field');
  const dialog = page.getByRole('dialog');
  await field.fill('A new subject');
  await page.locator('[data-act=x-find]').click();
  await expect(dialog).toContainText('Search for «A new subject»');
  await dialog.getByText('Cancel').click();
  await expect(field).toHaveValue('A new subject');
  await field.fill('/find another subject');
  await field.press('Enter');
  await expect(dialog).toContainText('Search for «another subject»');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await page.locator('[data-act=x-try]').first().click();
  await expect(dialog).toContainText('Search for');
  await dialog.getByText('Cancel').click();
  await openTopic(page, 'Blue light');
  await page.locator('.x-main [data-act=x-add]').click();
  await expect(dialog).toContainText('Add «Observing Blue light» to Materials');
  await dialog.getByText('Cancel').click();
  await expect(topics(page)).toHaveCount(2);
  expect((await pageOf(page, 'Blue light')).searches).toHaveLength(1);
});

test('the user corrects the dossier line by line', async ({ page }) => {
  await openExplore(page);
  await openTopic(page, 'Blue light');
  await page.locator('.tp-bar').getByRole('button', { name: 'Dossier' }).click();
  const pane = page.locator('.tp-pane');
  await expect(pane).toContainText('Nothing is settled yet.');
  await pane.getByRole('button', { name: 'Edit' }).click();
  const known = pane.getByRole('region', { name: 'What we know' });
  await known.getByLabel('Add a line').fill('Blue light keeps people awake');
  await known.getByLabel('Add a line').press('Enter');
  const line = known.getByLabel('Line of the dossier');
  await expect(line).toHaveValue('Blue light keeps people awake');
  await line.fill('Blue light in the evening keeps people awake');
  await line.press('Enter');
  await expect(page.locator('.toast')).toContainText('Line changed');
  const notes = async () => (await pageOf(page, 'Blue light')).notes.map(note => [note.kind, note.text, note.author]);
  await expect.poll(notes).toEqual([['known', 'Blue light in the evening keeps people awake', 'user']]);
  await known.getByRole('button', { name: /^Remove/ }).click();
  await expect.poll(notes).toEqual([]);
  await page.locator('.toast').filter({ hasText: 'Line removed' }).getByText('Undo').click();
  await expect.poll(notes).toHaveLength(1);
  await pane.getByRole('button', { name: 'Done' }).click();
  await expect(known).toContainText('Blue light in the evening');
});

test('a topic is renamed, pinned, archived with Undo, merged and deleted', async ({ page }) => {
  await openExplore(page);
  await openTopic(page, 'Leaf shape');
  await choose(page, 'Rename');
  const rename = page.getByRole('dialog', { name: 'Rename topic' });
  await rename.getByRole('textbox').fill('Leaves');
  await rename.getByRole('textbox').press('Enter');
  await expect(topic(page, 'Leaves')).toHaveCount(1);
  await choose(page, 'Pin');
  await expect(topics(page).first()).toContainText('Leaves');
  await choose(page, 'Archive');
  await expect(page.locator('.x-hero')).toBeVisible();
  await expect(page.locator('.x-fold summary')).toContainText('Archived');
  await page.locator('.toast').getByText('Undo').click();
  await expect(page.locator('.x-fold')).toHaveCount(0);

  await openTopic(page, 'Leaves');
  await choose(page, 'Merge into another topic');
  const merge = page.getByRole('dialog', { name: 'Merge «Leaves»' });
  await merge.getByRole('radio', { name: 'Blue light' }).click();
  await merge.getByRole('button', { name: 'Merge', exact: true }).click();
  await expect(topics(page)).toHaveCount(1);
  await expect(page.locator('.tb-crumb')).toContainText('Blue light');
  await expect(page.locator('.x-find')).toHaveCount(2);
  // The old name still finds the topic.
  expect((await pageOf(page, 'Blue light')).topic.past_titles).toContain('Leaves');

  await choose(page, 'Delete');
  const remove = page.getByRole('dialog', { name: 'Delete «Blue light»?' });
  await expect(remove).toContainText('Papers you added stay in Materials');
  await remove.getByRole('button', { name: 'Delete topic' }).click();
  await expect(topics(page)).toHaveCount(0);
  await expect(page.locator('.x-hero')).toContainText('Write what to look for');
  expect((await read<KbTopics>(page, '/kb/explore/topics')).items).toEqual([]);
});

test('the agent and a topic get their own characters and keep them', async ({ page }) => {
  await openExplore(page);
  await page.locator('.x-hero__f').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('group', { name: 'Shape' }).getByRole('button').nth(5).click();
  await dialog.getByRole('group', { name: 'Colour' }).getByRole('button').nth(2).click();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  const kept = () => page.evaluate(() => Object.keys(localStorage).filter(key => key.includes('ace')).map(key => localStorage.getItem(key)).join(' '));
  expect(await kept()).toMatch(/clover/);
  await openTopic(page, 'Blue light');
  await choose(page, 'Character');
  await dialog.getByRole('group', { name: 'Eyes' }).getByRole('button').nth(3).click();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect.poll(async () => (await pageOf(page, 'Blue light')).topic.face.eyes).toBe('big');
});

test('with the panel folded the topics open from the top bar, and a narrow window shows one side at a time', async ({ page }) => {
  await openExplore(page);
  const button = page.locator('.x-folded');
  await expect(button).toBeHidden();
  await page.locator('[data-act=side-toggle]').click();
  await button.click();
  const list = page.getByRole('dialog', { name: 'Topics' });
  await expect(list.locator('.x-tr')).toHaveCount(2);
  await list.locator('.x-tr').filter({ hasText: 'Blue light' }).click();
  await expect(list).toHaveCount(0);
  await expect(page.locator('.x-main')).toContainText('Observing Blue light');
  // There is room for both now, so the paper to start with is already open. In a narrow window it covers the conversation.
  await expect(page.locator('.tp-pane h2')).toHaveText('Observing Blue light');
  await page.setViewportSize({ width: 820, height: 700 });
  const width = (part: string) => page.locator(part).evaluate(el => el.getBoundingClientRect().width);
  expect(await width('.tp-pane')).toBeCloseTo(await width('.tp-in'), -1);
  await page.getByRole('button', { name: 'Close the paper' }).click();
  await expect(page.locator('.tp-pane')).toHaveCount(0);
  await expect(page.locator('.tp-chat textarea.cmp__field')).toBeVisible();
});

test('papers found by chats are moved through, set aside and restored from the keyboard', async ({ page }) => {
  await openOutside(page);
  const rows = page.locator('.x-row');
  await expect(page.locator('.x-grp__h')).toContainText('Because a chat searched the web');
  await page.keyboard.press('j');
  await page.keyboard.press('j');
  await expect(rows.nth(1)).toHaveClass(/is-open/);
  await page.keyboard.press('k');
  await expect(rows.first()).toHaveClass(/is-open/);
  await page.keyboard.press('x');
  await expect(rows).toHaveCount(2);
  await expect(page.getByText('Hidden across Explore', { exact: true })).toBeVisible();
  await page.getByText('Undo', { exact: true }).click();
  await expect(rows).toHaveCount(3);
  await page.locator('[data-act=x-add]').first().click();
  await page.getByRole('dialog').getByText('Cancel').click();
  const main = page.locator('.x-row__main');
  await main.first().click({ modifiers: ['ControlOrMeta'] });
  await main.nth(1).click({ modifiers: ['Shift'] });
  const actions = page.getByRole('toolbar', { name: 'Selection actions' });
  await expect(actions).toContainText('2 selected');
  await actions.getByLabel('Clear selection').click();
  await page.locator('.x-grp[data-g=chat] .x-a').click();
  await expect(page.locator('[data-rail=chats]')).toHaveAttribute('aria-current', 'page');
});

test('Select all follows the cursors without mounting rows and changes only what chats found', async ({app,page}) => {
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
    // Two of three papers belong to a chat and wait here. The third belongs to a topic.
    const findings = Array.from({length:90}, (_,i) => {
      const item = i % 3 === 2 ? search : chat;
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
      if (input.path === '/kb/explore/topics') {return success({items:[]});}
      if (input.path === '/kb/explore/overview') {return success({papers:[],funnel:[]});}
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
  const place = page.locator('.sd-list').getByRole('button', {name:'Found by chats'});
  await openFoundByChats(page);
  await expect(rows).toHaveCount(24);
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
  await expect(place).toHaveAttribute('aria-current','true');
  await expect(rows).toHaveCount(0);
  const works = Array.from({length:87}, (_,i) => i).filter(i => i % 3 !== 2).map(i => 'w'+i);
  expect((await writes()).sort()).toEqual(works.map(id => 'dismiss:'+id).sort());
  await page.getByText('Undo', {exact:true}).click();
  await expect(place).toContainText('59');
  await expect(rows.first()).toBeVisible();
  expect((await writes()).sort()).toEqual(works.flatMap(id => ['dismiss:'+id,'restore:'+id]).sort());

  // Page two must remain mounted while another row is hidden and restored.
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
  await expect(place).toContainText('58');
  await page.getByText('Undo', {exact:true}).last().click();
  await expect(place).toContainText('59');
  await expect(active).toHaveClass(/is-open/);
  expect(await original.evaluate(el => el.isConnected)).toBe(true);
  expect(await scroll()).toBeGreaterThanOrEqual(top - 80);
  await original.dispose();
});

test('ask opens a paper discussion', async ({ page }) => {
  await openOutside(page);
  await page.locator('.x-row__main').first().click();
  await page.locator('.x-row.is-open').getByText('Ask about it').click();
  await expect(page.locator('[data-rail=chats]')).toHaveAttribute('aria-current', 'page');
});

test('import receipts distinguish abstracts and links without contacting a publisher', async ({page,app}) => {
  await openOutside(page);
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
