import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { chatTest, expect, studyTest, test } from './fixture';
import { openSettings } from './navigate';

const mod = process.platform==='darwin'?'Meta':'Control';
const where = (page:Page,s:string) => expect(page.locator('.kb-app')).toHaveAttribute('data-section',s);
async function palette(page:Page) {
  await page.keyboard.press(mod+'+k');
  const input = page.locator('.ps input');
  await expect(input).toBeFocused();
  return input;
}

test('rail, title bar, command shortcuts, keyboard focus and recovery [perf:P04]', async ({page})=>{
  const frame=page.locator('.kb-app');
  const graph = page.locator('[data-rail=wiki] + [data-rail=graph]:has(+ .fc-own > [data-rail=explore])');
  await expect(graph).toHaveAccessibleName('Graph');
  await expect(graph.locator('use').first()).toHaveAttribute('href','#i-graph');
  await expect(page.locator('symbol#i-graph')).toHaveCount(1);
  for (const section of ['materials','wiki','graph','explore','study','notifications','chats']){
    const button=page.locator('[data-rail='+section+']');
    await button.click();
    await where(page,section);
    await expect(button).toHaveAttribute('aria-current','page');
    await expect(page.locator('.kb-main .view')).not.toBeEmpty();
  }
  await openSettings(page);
  await where(page,'settings');
  await page.locator('[data-act=side-toggle]').click();
  await expect(frame).toHaveAttribute('data-side','closed');
  // The folded panel is the same list of sections as icons, and the hidden one leaves the keyboard's path.
  const rail=page.locator('.kb-rail');
  await expect(page.locator('.kb-sb__wide')).toHaveAttribute('inert','');
  await expect(page.locator('[data-rail=wiki]')).toHaveCount(1);
  await expect(rail.locator('[data-rail=settings]')).toHaveAttribute('aria-current','page');
  await expect(page.locator('[data-act=side-toggle]')).toBeFocused();
  for (const section of ['materials','wiki','graph','explore','study','chats','notifications']){
    await rail.locator('[data-rail='+section+']').click();
    await where(page,section);
  }
  await page.keyboard.press(mod+'+Backslash');
  await expect(frame).toHaveAttribute('data-side','open');
  await page.keyboard.press(mod+'+Comma');
  await where(page,'settings');
  await page.keyboard.press(mod+'+n');
  await where(page,'chats');
  const bar=page.locator('.kb-titlebar__right');
  await expect(bar.locator('button')).toHaveCount(1);
  await expect(bar.getByRole('button',{name:'Record'})).toHaveText('');
  await expect(page.locator('.sb-brand').getByRole('button',{name:'Search or ask ⌘K'})).toHaveText('');
  await page.locator('.cmp [data-act=attach]').click();
  await page.getByRole('tab',{name:'Files'}).click();
  await expect(page.locator('.a9-drop')).toBeVisible();
  await page.keyboard.press('Escape');
  for(const open of [()=>page.keyboard.press(mod+'+i'),async()=>{
    await page.locator('[data-rail=materials]').click();
    await page.locator('[data-act=add-material]').click();
  }]){
    await open();
    await expect(page.locator('.scrim')).toContainText('Add material');
    await page.keyboard.press('Escape');
    await expect(page.locator('.scrim')).toHaveCount(0);
  }
  await page.locator('.kb-find').click();
  await expect(page.locator('.ps input')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('.kb-find')).toBeFocused();
  for(const [label,section] of [['Due cards','study'],['Decisions waiting','notifications'],['New chat','chats']] as const){
    await palette(page);
    await page.locator('.ps-row').filter({hasText:label}).click();
    await where(page,section);
  }
});

studyTest('one paused query, category preview, key navigation, recent search, deck and quiz [perf:P31] [perf:P32]',async({page,app})=>{
  await app.evaluate(()=>{
    const inspect = Object.assign(globalThis,{paperQueries:0});
    // The main process receives invoke() on a dedicated channel. Count actual
    // loopback requests at the HTTP client, including retries.
    const {channel}=process.getBuiltinModule('node:diagnostics_channel');
    for (const event of ['undici:request:create','http.client.request.start']) {
      channel(event).subscribe(value=>{
        if(!value||typeof value!=='object'||!('request' in value)){return;}
        const req=value.request;
        if(req && typeof req==='object' && 'path' in req && typeof req.path==='string'
          && req.path.split('?')[0]==='/kb/paper/search'){inspect.paperQueries++;}
      });
    }
  });
  const input=await palette(page);
  await input.pressSequentially('Botany');
  await page.locator('.ps-row').filter({hasText:'Botany notebook'}).hover();
  await expect(page.locator('.ps-pv .ps-ref')).toContainText('Field notes');
  const tabs=page.locator('.ps-scopes');
  for (const name of ['materials','wiki','study','chats','settings','all']){
    await input.press('Tab');
    await expect(tabs.locator('[aria-selected=true]')).toHaveAttribute('data-s',name);
  }
  await input.press('Shift+Tab');
  await expect(tabs.locator('[aria-selected=true]')).toHaveAttribute('data-s','settings');
  await tabs.locator('[data-s=materials]').click();
  await input.press('ArrowDown');
  await expect(page.locator('.ps-pv h3')).toHaveText('Botany notebook');
  expect(await app.evaluate(()=>{
    const root:object=globalThis;
    if(!('paperQueries' in root)||typeof root.paperQueries!=='number'){throw Error('Missing search counter');}
    return root.paperQueries;
  })).toBe(1);
  await input.press('Enter');
  await where(page,'materials');
  await palette(page);
  await page.locator('.ps-row').getByText('Botany',{exact:true}).click();
  await expect(input).toHaveValue('Botany');
  await input.fill('Field notes');
  await tabs.locator('[data-s=wiki]').click();
  await page.locator('.ps-row:not(.ps-row--ask)').filter({hasText:'Field notes'}).click();
  await where(page,'wiki');
  await palette(page);
  await input.fill('Garden');
  await tabs.locator('[data-s=study]').click();
  await page.locator('.ps-row').filter({hasText:'Garden cards'}).click();
  await expect(page.locator('.kb-aside')).toContainText('Garden cards');
  await palette(page);
  await input.fill('Garden');
  await tabs.locator('[data-s=study]').click();
  await page.locator('.ps-row').filter({hasText:'Garden quiz'}).click();
  await expect(page.getByText('Choose a colour',{exact:true})).toBeVisible();
});

chatTest('open existing chat, navigate to setting, explicitly Ask once, private journal',async({page,app,dir})=>{
  const input=await palette(page);
  await input.fill('Reading notes');
  await page.locator('.ps-scopes [data-s=chats]').click();
  await page.locator('.ps-row:not(.ps-row--ask)').filter({hasText:'Reading notes'}).click();
  await expect(page.locator('.ch-scroll')).toBeVisible();
  await palette(page);
  await input.fill('animals');
  await page.locator('.ps-scopes [data-s=settings]').click();
  await page.locator('.ps-row:not(.ps-row--ask)').first().click();
  await where(page,'settings');
  await palette(page);
  await input.fill('New question');
  await page.locator('.ps-row--ask').click();
  await expect(page.locator('.ch-scroll')).toContainText('Streaming answer');
  const journal=()=>readFile(join(dir,'performance.jsonl'),'utf8').catch(()=>'');
  await expect.poll(journal).toContain('"P08"');
  const data=await journal();
  expect(data).not.toContain('New question');
  for(const line of data.trim().split('\n')){
    expect(JSON.parse(line)).toEqual({at:expect.any(Number),ms:expect.any(Number),metric:expect.stringMatching(/^(P\d{2}a?(\.\w+)?|shell|ready|read|write)$/)});
  }
  const sent=await app.evaluate(()=>{
    const root:object=globalThis;
    if(!('paperBB' in root)||!Array.isArray(root.paperBB)){throw Error('Missing isolated BB request history');}
    return root.paperBB.filter((r:unknown)=>r && typeof r==='object' && 'op' in r && r.op==='send').length;
  });
  expect(sent).toBe(1);
});
