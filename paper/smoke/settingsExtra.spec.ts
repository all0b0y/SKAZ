import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import type { ElectronApplication } from 'playwright';
import { CHANNELS } from '../../electron/channels';
import type { BridgeRequest } from '../src/types';
import { chatTest, expect, onboardingTest, test } from './fixture';
import { openSettings } from './navigate';

const row = (page:Page, id:string) => page.locator('#set-body [data-row="'+id+'"]');
async function section(page:Page, tab:string) {
  const item = page.locator('#set-nav [data-v="'+tab+'"]');
  await item.click();
  await expect(item).toHaveAttribute('aria-current','true');
}
async function settings(page:Page, tab:string) {
  await openSettings(page);
  await section(page,tab);
}
async function library(page:Page) {
  return page.evaluate(async () => {
    const result = await window.skaz.request<{state:string; root:string|null}>({method:'GET',path:'/kb/library'});
    if (!result.ok) {throw new Error(result.detail);}
    return result.data;
  });
}
async function switchOff(toggle:Locator) {
  await expect(toggle).toBeEnabled();
  if (!await toggle.isChecked()) {
    await toggle.click();
    await expect(toggle).toBeChecked();
  }
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toBeEnabled();
}

// Each fixture owns one disposable Electron process. Never call the host's Obsidian,
// updater, Finder or browser from these scenarios.
async function interceptNative(app:ElectronApplication) {
  await app.evaluate(({ipcMain,app},channels) => {
    const calls:Array<string> = [];
    Object.assign(globalThis,{paperSettingsActions:calls});
    for (const id of [channels.openInObsidian,channels.openLogsFolder,channels.updateGet,
      channels.updateCheck,channels.paperProject]) {ipcMain.removeHandler(id);}
    ipcMain.handle(channels.openInObsidian,(_event,target:{kind:string},options:{restart:boolean}) => {
      calls.push(target.kind+(options.restart ? ':restart' : ':open'));
      return options.restart ? {ok:true} : {ok:false,reason:'obsidian_running'};
    });
    ipcMain.handle(channels.openLogsFolder,() => {calls.push('logs'); return true;});
    ipcMain.handle(channels.updateGet,() => ({phase:'idle',current:app.getVersion()}));
    ipcMain.handle(channels.updateCheck,() => {
      calls.push('updates');
      return {phase:'up_to_date',current:app.getVersion()};
    });
    ipcMain.handle(channels.paperProject,() => {calls.push('project');});
  },CHANNELS);
  return () => app.evaluate(() => {
    const main:object = globalThis;
    return 'paperSettingsActions' in main ? main.paperSettingsActions : undefined;
  });
}

onboardingTest('Welcome keyboard loop, empty keys and first file passed to review on Start', async ({page,dir,app}) => {
  const nativeCalls = await interceptNative(app);
  const file = join(dir,'Documents','first-paper.txt');
  await writeFile(file,'A willow seedling needs moist soil.');
  const welcome = page.getByRole('dialog',{name:'Getting started'});
  const tour = welcome.getByRole('button',{name:/Show me how/});
  await tour.focus();
  await page.keyboard.press('Shift+Tab');
  await expect(welcome.getByRole('button',{name:/just sign in/})).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(tour).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(welcome.getByRole('tab')).toHaveCount(5);
  const wiki = welcome.getByRole('button',{name:'Wiki language'});
  await wiki.click();
  await page.getByRole('option',{name:/Español/}).click();
  await expect(wiki).toHaveText('Español');
  await welcome.getByRole('tab',{name:/Who answers/}).click();
  const router = welcome.getByLabel('OpenRouter key',{exact:true});
  await expect(router).toHaveValue('');
  await welcome.getByRole('button',{name:'Check',exact:true}).click();
  await expect(router).toBeFocused();
  await router.press('Escape');
  await expect(welcome.locator('.o50-step')).toHaveAttribute('data-k','agent');
  await welcome.getByRole('button',{name:'Later'}).click();
  await welcome.getByRole('switch',{name:'Open in Obsidian'}).click();
  await switchOff(welcome.getByRole('switch',{name:'New files go into the wiki'}));
  const choosing = page.waitForEvent('filechooser');
  await welcome.getByRole('button',{name:/Choose files/}).click();
  await (await choosing).setFiles(file);
  await expect(welcome).toContainText('1 selected · review after setup');
  await welcome.getByRole('button',{name:'Next'}).click();
  await welcome.getByRole('radio',{name:'Soniox'}).click();
  const soniox = welcome.getByLabel('Soniox API key',{exact:true});
  await expect(soniox).toHaveValue('');
  await welcome.getByRole('button',{name:'Check',exact:true}).click();
  await expect(soniox).toBeFocused();
  await soniox.press('Enter');
  await welcome.getByRole('radio',{name:'This computer'}).click();
  await expect(welcome.locator('.o51-asr')).toHaveAttribute('data-for','local');
  const cards = welcome.locator('#o50-cards');
  await expect(cards).toHaveText(/^\d+$/);
  if (Number(await cards.innerText()) <= 5) {
    await welcome.getByRole('button',{name:'More'}).click();
    await expect(welcome.getByRole('button',{name:'Fewer'})).toBeEnabled();
  }
  const daily = Number(await cards.innerText())-5;
  await welcome.getByRole('button',{name:'Fewer'}).click();
  await expect(cards).toHaveText(String(daily));
  await switchOff(welcome.getByRole('switch',{name:/animals/i}));
  await welcome.getByRole('button',{name:'Next'}).click();
  await expect(welcome.locator('.o50-sum')).toContainText(daily+' new cards a day · speech on this computer');
  await expect(welcome.locator('.o50-sum')).toContainText(' · Obsidian');
  expect(await nativeCalls()).toEqual([]);
  await welcome.getByRole('button',{name:'Start using SKAZ'}).click();
  const review = page.getByRole('dialog',{name:'Add material'});
  await expect(review.locator('.ai-it')).toContainText('first-paper.txt');
  expect(await nativeCalls()).toEqual(['library:open']);
  await switchOff(review.getByRole('switch',{name:'Add to wiki after reading'}));
  await review.locator('[data-act=ai-add]').click();
  await page.locator('.toast').getByRole('button',{name:'Show',exact:true}).click();
  await expect(page.locator('.r50p__txt').first()).toContainText('A willow seedling needs moist soil.');
});

onboardingTest('Later finishes the short route using the suggested temporary library', async ({page,dir}) => {
  const welcome = page.getByRole('dialog',{name:'Getting started'});
  await welcome.getByRole('button',{name:/just sign in/}).click();
  await welcome.getByRole('button',{name:'Later'}).click();
  const folder = join(dir,'Documents','SKAZ');
  await expect(welcome.locator('.o50-sum')).toContainText(folder);
  await welcome.getByRole('button',{name:'Start using SKAZ'}).click();
  await expect(welcome).toHaveCount(0);
  expect(await library(page)).toMatchObject({state:'ready',root:folder});
});

test('Dropdown keyboard wrap, typeahead and Enter with or without a search result', async ({page}) => {
  await settings(page,'language');
  const dates = row(page,'date-format').getByRole('button',{name:'Dates and numbers'});
  const options = page.getByRole('option');
  await dates.click();
  await expect(options).toHaveCount(4);
  await page.keyboard.press('Home');
  await expect(options.first()).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(options.last()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(options.first()).toBeFocused();
  await page.keyboard.press('End');
  await expect(options.last()).toBeFocused();
  await page.keyboard.press('m');
  await expect(options.filter({hasText:'March 12,'})).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dates).toHaveText('March 12, 2026 · 1,234.5');
  await expect(dates).toBeFocused();
  await dates.click();
  await expect(options.filter({hasText:'March 12,'})).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(options.filter({hasText:'12 марта'})).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dates).toContainText('12 марта');
  const answer = row(page,'answer-language').locator('.dd50');
  await answer.click();
  const input = page.getByRole('listbox').getByRole('textbox');
  await input.fill('xyzzy');
  await input.press('Enter');
  await expect(page.locator('.dd50__none')).toContainText('xyzzy');
  await input.fill('Français');
  await expect(options).toHaveCount(1);
  await input.press('Enter');
  await expect(answer).toHaveText('Français');
});

chatTest('Manage and refresh simulated agents, jump from empty search and persist a wiki model', async ({page,app}) => {
  await settings(page,'ai');
  const checks = () => app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(r => r.action === 'statuses').length);
  for (const id of ['codex','hermes']) {
    const manage = row(page,'agent-'+id).getByRole('button',{name:/More for/});
    await manage.click();
    const setup = page.locator('.a50[data-id="'+id+'"]');
    const refresh = setup.getByRole('button',{name:'Refresh'});
    await expect(refresh).toBeEnabled();
    const before = await checks();
    await refresh.click();
    await expect.poll(checks).toBeGreaterThan(before);
    await expect(manage).toHaveAttribute('aria-expanded','true');
    await manage.click();
    await expect(setup).toHaveCount(0);
  }
  await row(page,'agent-codex').getByRole('button',{name:'Models'}).click();
  await page.locator('#s51-q').fill('zz-unavailable');
  await page.getByRole('dialog').getByRole('button',{name:'Add an account'}).click();
  await expect(page.getByLabel('Find a provider')).toBeVisible();
  await page.keyboard.press('Escape');
  await section(page,'models');
  const model = row(page,'wiki-model').getByRole('button',{name:'Wiki model'});
  await model.click();
  await page.getByRole('option',{name:/Paper Second · high/}).first().click();
  await expect(model).toHaveText('Paper Second · high');
  const stored = await page.evaluate(async () => {
    const result = await window.skaz.request<{wiki_model:string; wiki_effort:string}>({method:'GET',path:'/kb/settings/wiki'});
    if (!result.ok) {throw new Error(result.detail);}
    return result.data;
  });
  expect(stored).toMatchObject({wiki_model:'paper-second',wiki_effort:'high'});
});

test('Agent update switch and Wiki Run now dispatch only to an offline request handler', async ({page,app}) => {
  await settings(page,'wiki');
  await expect(row(page,'auto-files').getByRole('switch')).toBeEnabled();
  await section(page,'ai');
  const updates = row(page,'agent-updates').getByRole('switch');
  await expect(row(page,'agent-updates')).toContainText('does not support daily checks');
  await expect(updates).toBeEnabled();
  const initial = await updates.isChecked();
  // Use cached settings from the temporary library. Block every subsequent request,
  // including any background work that a real update check or wiki run could start.
  await app.evaluate(({ipcMain},{channel,initial}) => {
    let auto = initial;
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel,(_event,input:BridgeRequest) => {
      if (input.method === 'GET' && input.path === '/kb/agents/updates') {
        return {ok:true,status:200,data:{auto}};
      }
      if (input.method === 'PUT' && input.path === '/kb/agents/updates/settings' &&
        input.body && typeof input.body === 'object' && 'auto' in input.body && typeof input.body.auto === 'boolean') {
        auto = input.body.auto;
        return {ok:true,status:200,data:{auto}};
      }
      if (input.method === 'POST' && input.path === '/kb/wiki/connections/find') {
        return {ok:true,status:202,data:{id:'local-find',kind:'connections',state:'done'}};
      }
      return {ok:false,status:404,detail:'Outside the offline settings fixture'};
    });
  },{channel:CHANNELS.request,initial});
  await updates.click();
  await expect(updates).toHaveAttribute('aria-checked',String(!initial));
  await updates.click();
  await expect(updates).toHaveAttribute('aria-checked',String(initial));
  await section(page,'wiki');
  await row(page,'links-now').getByRole('button',{name:'Run now'}).click();
  await expect(page.locator('.toast')).toContainText('Looking for connections');
});

test('Empty speech key and cancelling the switch to Whisper leave permission off', async ({page}) => {
  await settings(page,'rec');
  const service = row(page,'asr-service').getByRole('radio',{name:'Soniox'});
  await service.click();
  await expect(service).toBeChecked();
  const key = row(page,'key-soniox');
  await expect(key.getByLabel('Soniox API key')).toHaveValue('');
  await key.getByRole('button',{name:'Check',exact:true}).click();
  await expect(key.getByLabel('Soniox API key')).toBeFocused();
  await expect(row(page,'soniox-consent').getByRole('switch')).not.toBeChecked();
  await section(page,'conn');
  await row(page,'local-whisper').getByRole('button',{name:'Download'}).click();
  await page.getByRole('dialog',{name:'Use Whisper on this computer?'}).getByRole('button',{name:'Cancel'}).click();
  await section(page,'rec');
  await expect(service).toBeChecked();
  await expect(row(page,'soniox-consent').getByRole('switch')).not.toBeChecked();
});

test('Install a selected local SKILL.md, undo removal, then remove without deleting the source', async ({page,app,dir}) => {
  const file = join(dir,'Documents','SKILL.md');
  const source = '---\nname: paper-outline\ndescription: Outline a paragraph.\n---\nWrite a short outline.\n';
  await writeFile(file,source);
  await app.evaluate(({dialog},path) => {
    dialog.showOpenDialog = async () => ({canceled:false,filePaths:[path]});
    dialog.showMessageBox = async (...args:Array<unknown>) => {
      const request = args.at(-1);
      const local = request && typeof request === 'object' && 'message' in request &&
        request.message === 'Install this skill?' && 'detail' in request &&
        typeof request.detail === 'string' && request.detail.split('\n\n').includes('SKILL.md');
      return {response:local ? 1 : 0,checkboxChecked:false};
    };
  },file);
  await settings(page,'skills');
  const body = page.locator('#set-body');
  await body.getByRole('button',{name:'Add MCP'}).click();
  const mcp = page.getByRole('dialog',{name:'Add an MCP connection'});
  await mcp.getByLabel('Command or URL').fill('invalid source');
  await mcp.getByLabel('Command or URL').press('Enter');
  await expect(page.getByText(/Enter an HTTPS URL, a localhost URL/)).toBeVisible();
  await mcp.getByRole('button',{name:'Cancel'}).click();
  await body.getByRole('tab',{name:/Skills/}).click();
  await body.getByRole('button',{name:'Add skill'}).click();
  const picker = page.getByRole('dialog',{name:'Add a skill'});
  await expect(picker.getByRole('button',{name:'Add',exact:true})).toBeDisabled();
  await picker.getByRole('button',{name:'Choose SKILL.md…'}).click();
  await expect(picker).toHaveCount(0);
  const skill = body.locator('.s51-tool').filter({hasText:'paper-outline'});
  await expect(skill).toContainText('Local file');
  const active = skill.getByRole('switch');
  if (await active.isChecked()) {await active.click();}
  await expect(active).not.toBeChecked();
  await skill.getByRole('button',{name:'Details'}).click();
  const remove = body.getByRole('button',{name:'Remove skill'});
  await remove.click();
  await expect(skill).toHaveCount(0);
  await expect(page.locator('.toast')).toContainText('«paper-outline» removed');
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await expect(skill).toBeVisible();
  await expect(active).not.toBeChecked();
  await skill.getByRole('button',{name:'Details'}).click();
  await remove.click();
  await expect(skill).toHaveCount(0);
  expect(await readFile(file,'utf8')).toBe(source);
});

test('A simulated MCP connection shows its tools, refreshes the list and can be removed', async ({page,app}) => {
  await settings(page,'skills');
  const body = page.locator('#set-body');
  await body.getByRole('button',{name:'Add MCP'}).click();
  // Isolate both native setup steps and the backend before entering a source.
  // No server, command or permission dialog is involved.
  const source = 'https://paper-test.invalid/mcp';
  await app.evaluate(({ipcMain},{channels,source}) => {
    const root = '/kb/settings/tools';
    const mcp = {id:'ext-000000000001',kind:'mcp',name:'Offline books',recipient:source,active:true,
      alias:null as string | null,tools:[{name:'list_books'}]};
    const target = '/kb/paper/tools/' + mcp.id;
    const refused = {ok:false,status:404,detail:'Outside the offline tools fixture'};
    let connected = false;
    for (const id of [channels.checkToolSource,channels.connectToolSource,channels.request]) {
      ipcMain.removeHandler(id);
    }
    ipcMain.handle(channels.checkToolSource,(_event,kind:string,url:string) =>
      kind === 'mcp' && url === source ? {ok:true,status:200,data:{check_id:'paper-check'}} : refused);
    ipcMain.handle(channels.connectToolSource,(_event,id:string) => {
      if (id !== 'paper-check') {return refused;}
      connected = true;
      return {ok:true,status:200,data:mcp};
    });
    ipcMain.handle(channels.request,(_event,input:BridgeRequest) => {
      if (input.method === 'GET' && input.path === root) {
        return {ok:true,status:200,data:{mcp:connected ? [mcp] : [],skills:[]}};
      }
      if (connected && input.method === 'PATCH' && input.path === root+'/'+mcp.id &&
          input.body && typeof input.body === 'object' && 'alias' in input.body && typeof input.body.alias === 'string') {
        mcp.alias = input.body.alias;
        return {ok:true,status:200,data:mcp};
      }
      if (connected && input.method === 'POST' && input.path === root+'/'+mcp.id+'/refresh') {
        mcp.tools.push({name:'read_book'});
        return {ok:true,status:200,data:mcp};
      }
      if (connected && input.method === 'DELETE' && input.path === target) {
        connected = false;
        return {ok:true,status:200,data:{undo_id:'offline-removal'}};
      }
      if (!connected && input.method === 'POST' && input.path === target+'/undo' &&
          input.body && typeof input.body === 'object' && 'undo_id' in input.body && input.body.undo_id === 'offline-removal') {
        connected = true;
        return {ok:true,status:204,data:null};
      }
      return refused;
    });
  },{channels:CHANNELS,source});
  const dialog = page.getByRole('dialog',{name:'Add an MCP connection'});
  await dialog.getByLabel('Name',{exact:true}).fill('Books on paper');
  await dialog.getByLabel('Command or URL').fill(source);
  await dialog.getByRole('button',{name:'Add',exact:true}).click();
  const connection = row(page,'tool-ext-000000000001');
  await expect(connection).toContainText('Books on paper');
  await connection.getByRole('button',{name:'1 tool'}).click();
  const tools = body.locator('.s51-tool__ts code');
  await expect(tools).toHaveText(['list_books']);
  await body.getByRole('button',{name:'Refresh tools'}).click();
  await expect(tools).toHaveText(['list_books','read_book']);
  await expect(connection.getByRole('button',{name:'2 tools'})).toBeVisible();
  await body.getByRole('button',{name:'Remove connection'}).click();
  await expect(connection).toHaveCount(0);
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await expect(connection).toContainText('Books on paper');
  await connection.getByRole('button',{name:'2 tools'}).click();
  await expect(tools).toHaveText(['list_books','read_book']);
  await body.getByRole('button',{name:'Remove connection'}).click();
  await expect(connection).toHaveCount(0);
});

test('Cancel editing and forgetting a temporary Me entry, then erase the populated graph', async ({page}) => {
  await settings(page,'me');
  const enabled = row(page,'me-enabled').getByRole('switch');
  await expect(enabled).toBeEnabled();
  if (!await enabled.isChecked()) {await enabled.click();}
  await expect(enabled).toBeChecked();
  const action = (name:string) => page.locator('#set-body').getByRole('button',{name,exact:true}).click();
  const text = 'Use plain words in summaries.';
  await action('Add');
  await page.getByLabel('New entry').fill(text);
  await action('Save');
  const entry = page.locator('.s51-me__l').filter({hasText:text});
  await entry.click();
  await action('Edit');
  await page.getByLabel('Edit entry').fill('Discard this edit.');
  await action('Cancel');
  await action('Forget…');
  await action('Cancel');
  await expect(entry).toBeVisible();
  await action('Erase…');
  await page.getByRole('dialog',{name:'Erase Me data?'}).getByRole('button',{name:'Erase', exact:true}).click();
  await expect(page.getByText('Me data erased',{exact:true})).toBeVisible();
  await expect(entry).toHaveCount(0);
});

test('Changing the active library requires confirmation and leaves the previous folder intact', async ({page,app,dir}) => {
  const original = join(dir,'Documents','SKAZ');
  const target = join(dir,'Documents','second-paper');
  const marker = join(original,'first-library.txt');
  await mkdir(target);
  await writeFile(marker,'First library');
  await app.evaluate(({dialog},path) => {
    dialog.showOpenDialog = async () => ({canceled:false,filePaths:[path]});
  },target);
  await settings(page,'storage');
  const folder = row(page,'lib-folder');
  const change = folder.getByRole('button',{name:'Change'});
  const confirm = page.getByRole('dialog',{name:'Change library folder?'});
  await expect(folder.locator('.set-path')).toHaveAttribute('title',original);
  await change.click();
  await expect(confirm).toContainText(target);
  await confirm.getByRole('button',{name:'Cancel'}).click();
  expect(await library(page)).toMatchObject({state:'ready',root:original});
  await change.click();
  await confirm.getByRole('button',{name:'Change',exact:true}).click();
  await expect(confirm).toHaveCount(0);
  await expect(folder.locator('.set-path')).toHaveAttribute('title',join(target,'SKAZ'));
  expect(await library(page)).toMatchObject({state:'ready',root:join(target,'SKAZ')});
  expect(await readFile(marker,'utf8')).toBe('First library');
});

test('Isolated IPC handles Obsidian restart, Open log, Check now and the project link', async ({page,app}) => {
  const nativeCalls = await interceptNative(app);
  await settings(page,'storage');
  const open = row(page,'obsidian').getByRole('button',{name:'Open'});
  const restart = page.getByRole('dialog',{name:'Restart Obsidian?'});
  await open.click();
  await restart.getByRole('button',{name:'Cancel'}).click();
  expect(await nativeCalls()).toEqual(['library:open']);
  await open.click();
  await restart.getByRole('button',{name:'Restart',exact:true}).click();
  await expect(restart).toHaveCount(0);
  await section(page,'privacy');
  await page.getByRole('button',{name:'Open log'}).click();
  await section(page,'about');
  const updates = row(page,'updates');
  await expect(updates).toContainText('idle');
  await updates.getByRole('button',{name:'Check now'}).click();
  await expect(updates).toContainText('Up to date');
  await row(page,'github').getByRole('button',{name:'all0b0y/skaz'}).click();
  await expect.poll(nativeCalls).toEqual(['library:open','library:open','library:restart','logs','updates','project']);
});

test('chooses who answers the wiki’s small decisions and shows what the checks counted', async ({page},info) => {
  await settings(page,'models');
  const decisions = row(page,'decisions');
  await decisions.scrollIntoViewIfNeeded();
  await expect(decisions.getByRole('radio')).toHaveText(['This computer','OpenRouter','Agent','Wiki model']);
  await page.screenshot({path:info.outputPath('decisions.png')});
  await decisions.getByRole('radio',{name:'This computer'}).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await page.screenshot({path:info.outputPath('decisions-download.png')});
  await dialog.getByRole('button',{name:'Cancel'}).click();
  await expect(dialog).toBeHidden();
  await section(page,'wiki');
  await row(page,'wiki-quality').getByRole('button',{name:'Open'}).click();
  await expect(page.getByRole('dialog',{name:'Wiki quality'})).toContainText('Corrected by you');
  await page.screenshot({path:info.outputPath('quality.png')});
});
