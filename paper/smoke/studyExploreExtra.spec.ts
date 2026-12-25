import { mkdir, readdir, realpath, rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { ElectronApplication, Locator, Page } from 'playwright';
import { CHANNELS } from '../../electron/channels';
import type { BridgeRequest, KbCorrection, KbNotificationFeed, KbNotifyRules, KbTopicChat, KbTopicPage, KbTopicPapers, KbTopics } from '../src/types';
import { expect, studyTest as test } from './fixture';
import { openSettings } from './navigate';

async function open(page: Page, section: 'study' | 'explore' | 'notifications') {
  await page.locator('[data-rail=' + section + ']').click();
  if (section === 'study') {
    await expect(page.locator('.sm-table tr.row')).toHaveCount(2);
    await expect(page.locator('.sm-tests')).toContainText('Garden quiz');
  } else if (section === 'explore') {
    await page.locator('.sd-list').getByRole('button', {name:'Found by chats'}).click();
    await expect(page.locator('.x-row')).toHaveCount(3);
  } else {
    await expect(page.locator('.nb-queue')).toContainText('Compare two notes');
  }
}

// Capture only writes from this disposable Electron process. Never read the system clipboard.
async function captureCopy(app: ElectronApplication) {
  await app.evaluate(({clipboard}) => {
    clipboard.writeText = async text => { Object.assign(globalThis, {paperCopied:text}); };
  });
  return () => app.evaluate(() => {
    const data:object = globalThis;
    return 'paperCopied' in data && typeof data.paperCopied === 'string' ? data.paperCopied.split('\n').sort() : [];
  });
}

test('study keyboard range, copy, restore and review just the two selected decks', async ({page, app}) => {
  const copied = await captureCopy(app);
  await open(page, 'study');
  const garden = page.locator('.sm-table tr.row').filter({hasText:'Garden cards'});
  const archive = page.locator('.sm-table tr.row').filter({hasText:'Archive cards'});
  const actions = page.getByRole('toolbar', {name:'Selection actions'});
  const review = actions.getByRole('button', {name:'Review'});
  await garden.press('End');
  await expect(page.locator('.sm-test')).toBeFocused();
  await page.keyboard.press('Home');
  await expect(garden).toBeFocused();
  await garden.press('Shift+ArrowDown');
  await expect(archive).toBeFocused();
  await expect(actions).toContainText('2 selected');
  await expect(review).toHaveCount(0);
  await archive.press('ControlOrMeta+c');
  await expect.poll(copied).toEqual(['Archive cards', 'Garden cards']);
  await archive.press('ControlOrMeta+a');
  await expect(actions).toContainText('3 selected');
  await actions.getByRole('button', {name:'Copy'}).click();
  await expect.poll(copied).toEqual(['Archive cards', 'Garden cards', 'Garden quiz']);
  await actions.getByLabel('Clear selection').click();
  await archive.press('F2');
  await page.getByRole('button', {name:'Restore', exact:true}).click();
  const rows = page.locator('.sm-table tr.row');
  await expect(page.locator('.sm-table .is-arch')).toHaveCount(0);
  await expect(rows).toHaveCount(2);
  await expect(archive).toBeVisible();
  await rows.first().click({modifiers:['ControlOrMeta']});
  await rows.last().click({modifiers:['Shift']});
  await expect(actions).toContainText('2 selected');
  await review.click();
  await expect(page.locator('.s50r__n')).toHaveText('1 / 7');
  await expect(actions).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('.s50r')).toHaveCount(0);
});

async function drag(page: Page, card: Locator, dx: number, dy: number) {
  // During the 3D flip even the center of the bounding box can miss the card.
  await card.evaluate(async el => {await Promise.all(el.getAnimations().map(anim => anim.finished));});
  const box = await card.boundingBox();
  if (!box) {throw new Error('Review card missing');}
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, {steps:6});
  await page.mouse.up();
}

test('study entry by Enter, guarded swipes, left and up grades and the difficult-card draft', async ({page}) => {
  await open(page, 'study');
  await expect(page.locator('.s50-now [data-act=sm-review]')).toBeEnabled();
  await page.locator('.tb-crumb h1').click();
  await page.keyboard.press('Enter');
  const card = page.locator('.s50c--top');
  await expect(card).toBeFocused();
  await card.press('Shift+Tab');
  await expect(page.getByLabel('Close review')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator('.rvw-ask')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Close review')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('.s50r')).toHaveCount(0);
  await page.getByText('Just 5 cards').click();
  await expect(card).toBeFocused();
  const question = await card.locator('h2').innerText();
  await drag(page, card, -155, 0);
  await expect(page.locator('.toast')).toContainText('Turn the card first');
  const position = page.locator('.s50r__n');
  for (const [i,grade] of ['left','up','2','good','easy'].entries()) {
    await expect(position).toHaveText((i + 1) + ' / 5');
    await expect(card).toBeFocused();
    await card.press('Space');
    await expect(card).toHaveClass(/is-flipped/);
    if (grade === 'left') {await drag(page,card,-155,0);}
    else if (grade === 'up') {await drag(page,card,0,-155);}
    else if (grade === '2') {await card.press('2');}
    else {await page.locator('.rvw-g[data-g=' + grade + ']').click();}
  }
  await expect(page.locator('.s50c--done')).toContainText('4 came back easily · 1 will come round again');
  await page.getByText('Talk through the tricky one').click();
  const draft = page.locator('textarea.cmp__field');
  await expect(draft).toHaveValue(/Объясни ещё раз сложные карточки/);
  expect(await draft.inputValue()).toContain(question);
  await expect(page.locator('.turn .msg--user')).toHaveCount(0);
});

test('quiz option shortcuts, Escape and navigation to the cited passage after a wrong answer', async ({page}) => {
  await open(page, 'study');
  const quiz = page.locator('.sm-test');
  await quiz.press('Space');
  const options = page.getByRole('radio');
  await expect(options).toHaveCount(3);
  await page.keyboard.press('b');
  await expect(options.nth(1)).toBeChecked();
  await page.keyboard.press('3');
  await expect(options.nth(2)).toBeChecked();
  await expect(options.nth(1)).not.toBeChecked();
  await page.keyboard.press('Escape');
  await expect(page.locator('.tst')).toHaveCount(0);
  await quiz.click();
  await page.getByLabel('Question 3', {exact:true}).click();
  const answer = page.getByLabel('Your answer');
  await answer.fill('violet');
  await answer.press('Enter');
  await expect(page.locator('.tst-said')).toContainText('The source says');
  await page.locator('.tst-cite').click();
  await expect(page.locator('.rdr-title')).toHaveText('Botany notebook');
  await expect(page.locator('.r50p__pages [data-fragment]')).toContainText('The iris has three petals');
});

test('quiz multiline draft survives navigation and skipped answers can be discussed without sending', async ({page}) => {
  await open(page, 'study');
  await page.locator('.sm-test').click();
  const jump = (n:number) => page.getByLabel('Question ' + n, {exact:true}).click();
  await jump(4);
  const answer = page.getByLabel('Your answer');
  await answer.fill('A flower');
  await answer.press('End');
  await answer.press('Shift+Enter');
  await answer.press('i');
  await jump(2);
  await page.keyboard.press('c');
  await expect(page.getByRole('checkbox').nth(2)).toBeChecked();
  await jump(4);
  await expect(answer).toHaveValue('A flower\ni');
  // Do not request an agent judgement.
  await page.locator('[data-act=tst-skip]').click();
  await expect(page.locator('.tst-sum li[data-v=skipped]')).toHaveCount(4);
  await page.getByText('Ask about the misses').click();
  // The chat opens beside the results. The questions go with the message, so they are not repeated in the field.
  await expect(page.locator('.tst-chat textarea.cmp__field')).toHaveValue(/^Разбери мои ошибки в тесте «[^»]+»\.$/);
  await expect(page.locator('.tst-chat .cmp__mentions')).toContainText('Your results');
  await expect(page.locator('.tst-sum li[data-v=skipped]')).toHaveCount(4);
  await expect(page.locator('.turn .msg--user')).toHaveCount(0);
});

const read = <T, >(page:Page, path:string, method:'GET'|'POST' = 'GET') => page.evaluate(async input => {
  const reply = await window.skaz.request<T>(input);
  if (!reply.ok) {throw new Error(reply.detail);}
  return reply.data;
}, {method,path});

test('Explore opens a paper from the keyboard, copies a range, gates bulk Add and undoes bulk dismissal', async ({page, app}) => {
  const copied = await captureCopy(app);
  await open(page, 'explore');
  const titles = await page.locator('.x-row__t b').allInnerTexts();
  expect(new Set(titles)).toEqual(new Set(['Observing Dry seeds','Observing Meadow grass','Observing Spring flowers']));
  const [first = '', second = '', third = ''] = titles;
  await page.locator('.x-row__main').first().press('Enter');
  await expect(page.locator('.x-row.is-open')).toContainText(first);
  // Capture the renderer intent, never launch the OS browser or follow the fixture DOI.
  await page.evaluate(() => {
    window.open = (url, target, features) => {
      Object.assign(window, {paperDoi:[String(url),target,features]});
      return null;
    };
  });
  await page.locator('.x-row.is-open [data-act=x-external]').click();
  expect(await page.evaluate(() => {
    const data:object = window;
    return 'paperDoi' in data ? data.paperDoi : undefined;
  }))
    .toEqual([expect.stringMatching(/^https:\/\/doi\.org\/10\.0000\/fixture\.\d$/),'_blank','noopener,noreferrer']);
  const rows = page.locator('.x-row__main');
  const actions = page.getByRole('toolbar', {name:'Selection actions'});
  await rows.first().press('Shift+ArrowDown');
  await expect(rows.nth(1)).toBeFocused();
  await rows.nth(1).press('ControlOrMeta+c');
  await expect.poll(copied).toEqual([first,second].sort());
  const science = await page.evaluate(async () => {
    const reply = await window.skaz.request<{enabled:boolean}>({method:'GET',path:'/kb/settings/science'});
    if (!reply.ok) {throw new Error(reply.detail);}
    return reply.data.enabled;
  });
  expect(science).toBe(false);
  await actions.getByRole('button', {name:'Add'}).click();
  const consent = page.getByRole('dialog');
  await expect(consent).toContainText(first + ', ' + second);
  await consent.getByText('Cancel').click();
  await actions.getByText('Not now').click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText(third);
  await page.locator('.toast').getByText('Undo').click();
  await expect(rows).toHaveCount(3);
  await rows.last().press('ArrowUp');
  await expect(rows.nth(1)).toBeFocused();
  await page.keyboard.press('Delete');
  await expect(rows).toHaveCount(2);
  await page.locator('.toast').getByText('Undo').click();
  await expect(rows).toHaveCount(3);
});

test('offline Explore consent, a paused search in its topic, continuation and Add', async ({page,app}) => {
  await open(page, 'explore');
  // A real topic with its real conversation. The search itself never leaves this process.
  const topic = (await read<KbTopics>(page, '/kb/explore/topics')).items.find(item => item.title === 'Blue light');
  if (!topic) {throw new Error('Missing seeded topic');}
  const at = '/kb/explore/topics/' + topic.id;
  const sample = {page:await read<Omit<KbTopicPage,'notes'>>(page, at), papers:(await read<KbTopicPapers>(page, at + '/papers')).items,
    chat:await read<KbTopicChat>(page, at + '/chat', 'POST'), main:await read<KbTopicChat>(page, '/kb/explore/chat', 'POST')};
  const chats = await Promise.all([sample.chat, sample.main].map(async ({chat_id}) => [chat_id, await read<{id:string}>(page, '/kb/chats/' + chat_id)] as const));
  const text = 'Offline plant observations';
  await app.evaluate(({ipcMain}, {channel,sample,chats,text}) => {
    const calls: Array<unknown> = [];
    Object.assign(globalThis, {paperOfflineCalls:calls});
    let enabled = false, started = false, retried = false, resumed = false;
    const at = '/kb/explore/topics/' + sample.page.topic.id;
    const run = {id:'offline-run',query:text,owner:'explore',topic_id:sample.page.topic.id,stage:'decision',plan:[],decision_choices:[],decision_provider:null,
      counters:{checked:4,after_rules:4,decided:0,on_topic:0,novelty_checked:0,new:0,covered:0,no_text:0},
      checkpoint:{id:'offline-checkpoint',revision:7,stage:'decision',cursor:null,completed_ids:[],pending_ids:[],saved_at:''}};
    const now = () => resumed ? {...run,state:'done',stop_reason:'completed',checkpoint:null} : {...run,state:'paused',stop_reason:'agent_required'};
    const topic = () => ({...sample.page.topic,title:text,ask:text,state:resumed ? 'idle' : 'paused'});
    const success = {ok:true,status:200};
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (_event, input:BridgeRequest) => {
      const {method,path,body} = input;
      if (path === '/kb/settings/science' && method === 'GET') {return {...success,data:{enabled}};}
      if (path === '/kb/settings/science' && method === 'PUT') {
        calls.push({path,body});
        enabled = true;
        return {...success,data:{enabled}};
      }
      if (method === 'POST' && path === '/kb/explore/runs' && enabled) {
        calls.push({path,body});
        started = true;
        return {...success,data:now()};
      }
      if (method === 'GET' && path === '/kb/explore/runs/offline-run') {return {...success,data:now()};}
      if (path === '/kb/explore/topics') {return {...success,data:{items:started && !input.query?.archived ? [topic()] : []}};}
      if (path === at) {
        return {...success,data:{...sample.page,topic:topic(),searches:sample.page.searches.map(search => ({...search,id:run.id,query:text,
          state:now().state,found:4,fit:1,new:1}))}};
      }
      if (path === at + '/chat') {return {...success,data:sample.chat};}
      if (path === '/kb/explore/chat') {return {...success,data:sample.main};}
      const chat = chats.find(([id]) => path === '/kb/chats/' + id);
      if (chat) {return {...success,data:chat[1]};}
      if (path === at + '/papers') {
        if (!retried) {
          retried = true;
          return {ok:false,status:503,detail:'Offline results interrupted'};
        }
        return {...success,data:{items:resumed ? sample.papers.map(paper => ({...paper,run_id:run.id})) : [],next_cursor:null}};
      }
      if (method === 'POST' && path === '/kb/explore/runs/offline-run/continue') {
        calls.push({path,body});
        resumed = true;
        return {...success,data:now()};
      }
      if (method === 'POST' && /^\/kb\/explore\/findings\/[^/]+\/seen$/.test(path)) {return {...success,data:null};}
      if (method === 'POST' && /^\/kb\/explore\/findings\/[^/]+\/materials$/.test(path) && resumed) {
        calls.push({path});
        return {...success,data:{material_id:'offline-receipt',content:'link_only',importing:false}};
      }
      if (method === 'GET' && path === '/kb/materials/offline-receipt') {
        return {ok:false,status:404,detail:'Offline receipt no longer available'};
      }
      if (path === '/kb/paper/notifications') {return {...success,data:{items:[],cursor:0,unread:0,requires_action:0}};}
      return {ok:false,status:404,detail:'Outside the offline Explore fixture'};
    });
  }, {channel:CHANNELS.request,sample,chats,text});
  const calls = () => app.evaluate(() => {
    const data:object = globalThis;
    return 'paperOfflineCalls' in data ? data.paperOfflineCalls : undefined;
  });
  await page.locator('[data-rail=wiki]').click();
  await page.locator('[data-rail=explore]').click();
  await page.locator('.x-hero textarea.cmp__field').fill(text);
  await page.locator('[data-act=x-find]').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText(text);
  expect(await calls()).toEqual([]);
  await dialog.getByText('Allow and continue').click();
  // The search opens its topic: what it was asked, why it stopped and a way to go on.
  await expect(page.locator('.tb-crumb')).toContainText(text);
  await page.locator('.tp-fail').getByText('Retry').click();
  await expect(page.locator('.tp-fail')).toHaveCount(0);
  const search = page.locator('.x-find');
  await expect(search.locator('.x-find__h')).toContainText(text);
  await expect(search).toContainText('Search paused');
  await expect(page.locator('.sd-list .x-tr').filter({hasText:text})).toContainText('Paused');
  await search.locator('[data-act=x-continue]').click();
  await expect(search).toContainText('Looked through 4 papers, 1 on topic, one was new to you.');
  await expect(search.locator('.x-main')).toContainText('Observing Blue light');
  const posted = [
    {path:'/kb/settings/science',body:{enabled:true,consent:'topics_dois_ids'}},
    {path:'/kb/explore/runs',body:{query:text,channels:['search']}},
    {path:'/kb/explore/runs/offline-run/continue',body:{checkpoint_id:'offline-checkpoint',revision:7}},
  ];
  await expect.poll(calls).toEqual(posted);
  const id = await search.locator('.x-main').getAttribute('data-id');
  if (!id) {throw new Error('Missing finding');}
  await search.locator('.x-main [data-act=x-add]').click();
  await expect(page.locator('.toast').filter({hasText:'is in Materials'})).toBeVisible();
  expect(await calls()).toEqual([...posted,{path:'/kb/explore/findings/' + id + '/materials'}]);
  await page.locator('.toast').getByRole('button',{name:'Open'}).click();
  await expect(page.locator('[data-rail=materials]')).toHaveAttribute('aria-current','page');
  await expect(page.getByRole('alert').filter({hasText:'Offline receipt no longer available'})).toBeVisible();
});

test('notification preference persists, the digest opens its source and all accepted words are applied', async ({page}) => {
  await open(page, 'notifications');
  const readRule = () => page.evaluate(async () => {
    const reply = await window.skaz.request<KbNotifyRules>({method:'GET',path:'/kb/settings/notifications'});
    if (!reply.ok) {throw new Error(reply.detail);}
    return reply.data.rules.find(rule => rule.kind === 'connections')?.on;
  });
  const previous = await readRule();
  expect(typeof previous).toBe('boolean');
  const rule = page.getByRole('switch', {name:'New connections'});
  await expect(rule).toHaveAttribute('aria-checked',String(previous));
  await rule.click();
  await expect.poll(readRule).toBe(!previous);
  await page.locator('.nb-digest').getByText('Notebook ready').click();
  await expect(page.locator('.rdr-title')).toHaveText('Botany notebook');
  await open(page, 'notifications');
  await expect(rule).toHaveAttribute('aria-checked',String(!previous));
  const card = page.locator('.nb-q').filter({hasText:'Check two words'});
  await card.locator('.nb-q__t').click();
  const boxes = card.locator('.box');
  const accept = card.getByRole('button', {name:/Accept/});
  await expect(boxes).toHaveCount(2);
  await boxes.first().click();
  await boxes.last().click();
  await expect(accept).toBeDisabled();
  await expect(accept).toContainText('0');
  await boxes.last().click();
  await boxes.first().click();
  await expect(accept).toContainText('2');
  await accept.click();
  await expect(card).toHaveCount(0);
  await expect(page.locator('.nb-log')).toContainText('Corrections reviewed');
  const changes = await page.evaluate(async () => {
    const notices = await window.skaz.request<KbNotificationFeed>({method:'GET',path:'/kb/paper/notifications'});
    if (!notices.ok) {throw new Error(notices.detail);}
    const id = notices.data.items.find(n => n.kind === 'doubtful_corrections')?.subject?.id;
    if (!id) {throw new Error('Missing correction source');}
    const reply = await window.skaz.request<Array<KbCorrection>>({method:'GET',path:'/kb/materials/' + id + '/corrections'});
    if (!reply.ok) {throw new Error(reply.detail);}
    return reply.data.map(word => [word.after,word.state]);
  });
  expect(changes).toEqual([['purple','applied'],['iris','applied']]);
});

test('moved URL keeps the draft on error and resubmits by button in the offline notification fixture', async ({page,app}) => {
  await open(page, 'notifications');
  const card = page.locator('.nb-q').filter({hasText:'Source moved'});
  const feed = await page.evaluate(async () => {
    const reply = await window.skaz.request<KbNotificationFeed>({method:'GET',path:'/kb/paper/notifications'});
    if (!reply.ok) {throw new Error(reply.detail);}
    return reply.data;
  });
  // An actual URL resolution would re-read a website. Never forward a request in this case.
  // The stub forwards payloads untouched. Keep their recursive JSON types
  // out of Playwright's recursive argument-mapping type.
  const items = feed.items.map(item => {
    const payload: object = item.payload;
    return {...item,payload};
  });
  await app.evaluate(({ipcMain}, {channel,feed}) => {
    const moved = feed.items.find(n => n.kind === 'link_failed');
    if (!moved) {throw new Error('Missing fixture link');}
    const endpoint = '/kb/notifications/' + moved.id;
    const attempts:Array<unknown> = [];
    Object.assign(globalThis, {paperUrlAttempts:attempts});
    const success = {ok:true,status:200};
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (_event, input:BridgeRequest) => {
      if (input.method === 'POST' && input.path === endpoint + '/resolve') {
        attempts.push(input.body);
        if (attempts.length === 1) {return {ok:false,status:409,detail:'Offline update interrupted'};}
        moved.resolved_at = new Date().toISOString();
        moved.resolution = 'fix_url';
        moved.read_at = moved.resolved_at;
        return {...success,data:moved};
      }
      if (input.method === 'POST' && (input.path === endpoint + '/read' || input.path === '/kb/paper/notifications/read-updates')) {
        return {...success,data:null};
      }
      if (input.method === 'GET' && input.path === '/kb/paper/notifications') {
        const queue = feed.items.filter(n => n.requires_action && !n.resolved_at);
        const log = feed.items.filter(n => !queue.includes(n));
        return {...success,data:{...feed,items:input.query?.section === 'decisions' ? queue : log,
          requires_action:queue.length,updates:log.length,unread_updates:0,next_id:null}};
      }
      return {ok:false,status:404,detail:'Outside the offline notification fixture'};
    });
  }, {channel:CHANNELS.request,feed:{...feed,items}});
  const update = card.getByRole('button', {name:'Update'});
  await update.click();
  const address = card.getByLabel('New address');
  const value = 'https://example.invalid/replacement';
  await address.fill(value);
  await address.press('Enter');
  await expect(page.locator('.toast')).toContainText('Offline update interrupted');
  await expect(address).toHaveValue(value);
  await update.click();
  await expect(card).toHaveCount(0);
  await expect(page.locator('.nb-log__r').filter({hasText:'Source moved'})).toContainText('Link updated');
  const request = {action:'fix_url',text:value};
  expect(await app.evaluate(() => {
    const data:object = globalThis;
    return 'paperUrlAttempts' in data ? data.paperUrlAttempts : undefined;
  })).toEqual([request,request]);
});

test('local Markdown export, Show in folder and a moved export stay inside the disposable profile', async ({page,app,dir}) => {
  // Warm both sections. Otherwise the first visit could hide a stale-cache bug.
  await open(page, 'notifications');
  await expect(page.locator('.nb-log')).toContainText('Notebook ready');
  await expect(page.locator('.nb-log')).not.toContainText('Export finished');
  const documents = join(dir,'Documents');
  expect(await realpath(documents)).toBe(documents);
  const target = join(documents,'Offline export');
  await mkdir(target,{mode:0o700});
  expect(await realpath(target)).toBe(target);
  expect(await readdir(target)).toEqual([]);
  // The actual picker permission, export and path validation run in the app.
  // Intercept the two possible OS actions in the temporary Electron process.
  await app.evaluate(({dialog,shell}, folder) => {
    dialog.showOpenDialog = async () => ({canceled:false,filePaths:[folder]});
    const opened:Array<string> = [];
    Object.assign(globalThis, {paperExportOpens:opened});
    shell.openPath = async path => {
      opened.push(path);
      return path === folder ? '' : 'Unexpected export location';
    };
    shell.showItemInFolder = () => {opened.push('unexpected file');};
  },target);
  const opens = () => app.evaluate(() => {
    const data:object = globalThis;
    return 'paperExportOpens' in data ? data.paperExportOpens : undefined;
  });
  await openSettings(page);
  await page.locator('#set-nav [data-v=storage]').click();
  await page.locator('#set-body [data-row=export] button').click();
  await expect.poll(() => page.evaluate(async () => {
    const reply = await window.skaz.request<KbNotificationFeed>({method:'GET',path:'/kb/paper/notifications'});
    if (!reply.ok) {throw new Error(reply.detail);}
    return reply.data.items.find(n => n.kind === 'export_done')?.payload.path;
  })).toBe(target);
  expect((await readdir(target,{recursive:true})).some(name => name.endsWith('.md'))).toBe(true);
  await open(page,'notifications');
  const show = page.locator('.nb-log__r').filter({hasText:'Export finished'}).getByText('Show in folder');
  await expect(show).toBeVisible({timeout:5000});
  await show.click();
  await expect.poll(opens).toEqual([target]);
  await rename(target,join(documents,'Moved export'));
  await show.click();
  await expect(page.locator('.toast')).toContainText('The export is no longer available.');
  expect(await opens()).toEqual([target]);
});
