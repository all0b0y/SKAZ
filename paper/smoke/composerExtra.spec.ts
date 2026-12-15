import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ElectronApplication, Page } from 'playwright'
import { CHANNELS } from '../../electron/channels'
import type { BbChatRequest, BbChatResponse, BbProviderRequest, BbProviderResult } from '../src/types'
import { installChatBridge } from './chatBridge'
import { chatTest as test, expect, studyTest } from './fixture'

// Each test owns a temporary library and a disposable BB transport. Inspect
// the requests received by the main process, including unexpected duplicates.
function sends(app: ElectronApplication) {
  return app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(r => r.op === 'send'))
}

async function openNotes(page: Page) {
  await page.locator('.sd-list [data-chat-id=notes]').click()
  await expect(page.locator('.ch-head h2')).toHaveText('Reading notes')
  await expect(page.locator('.ch-dock .cmp')).toHaveAttribute('data-context-ready','true')
  return page.locator('textarea.cmp__field')
}

test('each remaining home suggestion sends the displayed question with its own focus', async ({ app, page }) => {
  const expected: Array<{searchRules:{mode:string};input:{text:string}}> = []
  for (const mode of ['library','materials','wiki','agent']) {
    // The first Materials prompt already has a dedicated case in composer-chat.
    for (let i = mode === 'materials' ? 1 : 0; i < 3; i++) {
      if (expected.length) {await page.locator('.sd-head').getByLabel('New chat').click()}
      await expect(page.locator('.cmp--home')).toHaveAttribute('data-context-ready','true')
      await page.locator('.hm-mode[data-v=' + mode + ']').click()
      const chip = page.locator('.hm-chips .chip').nth(i)
      const text = await chip.innerText()
      await chip.click()
      await expect(page.locator('.turn .msg--user[data-message-id] .q')).toHaveText(text)
      expected.push({searchRules:{mode},input:{text}})
    }
  }
  expect(await sends(app)).toMatchObject(expected)
})

test('palette ArrowUp returns to Ask and Enter starts one conversation', async ({ app, page }) => {
  await openNotes(page)
  await page.keyboard.press('ControlOrMeta+k')
  const input = page.locator('.ps input')
  await input.fill('Seminar')
  const ask = page.locator('.ps-row--ask')
  await expect(page.locator('.ps-row[data-group=materials]')).toContainText('Seminar notes')
  await input.press('ArrowDown')
  await expect(ask).toHaveAttribute('aria-selected','false')
  await input.press('ArrowUp')
  await expect(ask).toHaveAttribute('aria-selected','true')
  await input.press('Enter')
  await expect(page.locator('.ch-head h2')).toHaveText('Seminar')
  await expect(page.locator('.turn .msg--user .q')).toHaveText('Seminar')
  expect(await sends(app)).toMatchObject([{input:{text:'Seminar'}}])
})

test('Ask without an agent preserves the draft and the setup previews perform no installation or sign-in', async ({ app, page }) => {
  // Override only the isolated status provider before recreating the renderer.
  await app.evaluate(({ ipcMain }, channel) => {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (_event, input: BbProviderRequest): BbProviderResult => {
      globalThis.paperChatHarness.paperBB.push(input)
      if (input.action !== 'statuses') {return {ok:false,error:'Only status lookup is available.'}}
      return {ok:true,action:'statuses',providers:[
        {id:'codex',enabled:true,health:'unsupported_version',canInstall:false,canUpdate:true,canSignIn:false,version:'1.0'},
        {id:'acp-hermes-agent',enabled:true,health:'unauthenticated',canInstall:false,canUpdate:false,canSignIn:true,version:null},
      ]}
    })
  }, CHANNELS.bbProvider)
  await page.reload()
  const notice = page.locator('.a50-auth[data-where=composer]')
  await expect(notice).toBeVisible()
  await page.locator('.kb-find').click()
  const query = page.locator('.ps input')
  await query.fill('Keep this question')
  await query.press('Enter')
  const field = page.locator('textarea.cmp__field')
  await expect(field).toHaveValue('Keep this question')
  await expect(notice).toBeVisible()
  await field.press('Enter')
  const picker = page.locator('.pk')
  await picker.locator('.a50-auth button').click()
  await picker.locator('[data-act=a50-open][data-id=hermes]').click()
  await expect(picker.locator('.a50[data-kind=signin]')).toContainText('Sign in to Hermes Agent')
  await picker.locator('.a50__back').click()
  await picker.locator('[data-act=pk-state][data-id=codex]').click()
  await expect(picker.locator('.a50[data-kind=update]')).toContainText('Update Codex')
  await picker.locator('.a50__back').click()
  await expect(picker.locator('[data-act=pk-agent][data-id=claude_code]')).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(field).toHaveValue('Keep this question')
  expect(await sends(app)).toEqual([])
  expect(await app.evaluate(() => globalThis.paperChatHarness.paperBB
    .filter(r => r.action && !['statuses','models'].includes(r.action)))).toEqual([])
})

test('Older reveals a hidden model, Favorites chooses it, and ArrowRight changes the sent effort', async ({ app, page }) => {
  await page.evaluate(async () => {
    const reply = await window.skaz.request({method:'PATCH',path:'/kb/agents/prefs/models',body:{
      changes:[
        {kind:'model',engine:'codex',model:'paper-second',value:false},
        {kind:'favorite',engine:'codex',model:'paper-second',value:true},
        {kind:'favorite',engine:'hermes',model:'paper-demo',value:true},
      ],
      catalog:{codex:['paper-demo','paper-second'],hermes:['paper-demo','paper-second']},
    }})
    if (!reply.ok) {throw new Error(reply.detail)}
  })
  await page.reload()
  const picker = page.locator('.pk')
  const trigger = page.locator('.pk-btn')
  await expect(trigger).toContainText('Paper Demo')
  await trigger.click()
  const second = picker.locator('.pk-model[data-id=paper-second]')
  await expect(picker.locator('.pk-model')).toHaveCount(1)
  await picker.getByRole('button',{name:'1 older'}).click()
  await expect(second).toHaveAttribute('aria-pressed','false')
  await picker.locator('.pk-fav').filter({hasText:'Paper Second'}).click()
  await expect(picker).toHaveCount(0)
  await expect(trigger).toContainText('Paper Second')
  await expect(page.locator('.cmp--home')).toHaveAttribute('data-context-ready','true')
  await trigger.click()
  await expect(second).toHaveAttribute('aria-pressed','true')
  await picker.getByRole('radio',{name:'Medium'}).press('ArrowRight')
  const high = picker.getByRole('radio',{name:'High'})
  await expect(high).toBeFocused()
  await expect(high).toHaveAttribute('aria-checked','true')
  await page.keyboard.press('Escape')
  await expect(page.locator('.cmp--home')).toHaveAttribute('data-context-ready','true')
  const field = page.locator('textarea.cmp__field')
  await field.fill('Use the selected effort')
  await field.press('Enter')
  await expect(page.locator('.ch-head h2')).toHaveText('Use the selected effort')
  expect(await sends(app)).toMatchObject([{providerId:'codex',model:'paper-second',reasoning:'high'}])
  await openNotes(page)
  await trigger.click()
  await expect(picker.locator('.pk-fav').filter({hasText:'paper-demo'})).toBeDisabled()
})

test('focus defaults survive reload and changing the current window keeps a separate chat grant', async ({ page }) => {
  const focus = page.locator('.cmp-focus')
  const panel = page.locator('.fp')
  await expect(page.locator('.cmp--home')).toHaveAttribute('data-context-ready','true')
  await focus.click()
  await panel.getByRole('radio',{name:/Materials/}).click()
  await panel.getByText('Ask each time').click()
  await panel.getByText('Last 5 years').click()
  await panel.getByLabel('Block a website').click()
  const domain = panel.getByLabel('Domain')
  await domain.fill('EXAMPLE.invalid')
  await domain.press('Enter')
  await expect(panel.locator('.fp-never')).toContainText('example.invalid')
  await panel.getByText('Use for new chats').click()
  await expect(page.locator('.toast')).toContainText('New chats will start with this focus')
  await panel.getByText('Done').click()
  await page.reload()
  await expect(focus).toHaveText('Materials')
  await focus.click()
  await expect(panel.getByText('Last 5 years')).toHaveAttribute('aria-pressed','true')
  await expect(panel.locator('.fp-never')).toContainText('example.invalid')
  await panel.getByText('Done').click()
  await openNotes(page)
  await expect(page.locator('.wb53')).toContainText('Web allowed')
  await focus.click()
  await panel.getByText('Last year',{exact:true}).click()
  await expect(panel.getByText('Use for new chats')).toBeEnabled()
  await panel.getByText('Done').click()
  await expect.poll(() => page.evaluate(async () => {
    const reply = await window.skaz.request({method:'GET',path:'/kb/chats/notes/search-rules'})
    if (!reply.ok) {throw new Error(reply.detail)}
    return reply.data
  })).toMatchObject({time_window:'1y',web_mode:'allow'})
  await expect(page.locator('.wb53')).toContainText('Web allowed')
})

test('built-in tool details carry the switch to Settings and slash Enter completes without sending', async ({ app, page }) => {
  const field = page.locator('textarea.cmp__field')
  await field.fill('/stu')
  await expect(page.locator('.sl')).toContainText('Agent commands are available in an active chat.')
  await field.press('Escape')
  await page.locator('.cmp-skills').click()
  await page.locator('.s9__row[data-id=humanizer] .s9__t').click()
  const detail = page.locator('.s9s')
  await expect(detail).toContainText('Built into SKAZ')
  const toggle = detail.getByRole('switch')
  const on = (await toggle.getAttribute('aria-checked')) === 'true'
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked',String(!on))
  await detail.getByText('Edit in Settings').click()
  await expect(page.locator('#set-body [data-row=humanizer]').getByRole('switch')).toHaveAttribute('aria-checked',String(!on))
  await page.locator('[data-rail=chats]').click()
  await openNotes(page)
  await field.fill('/stu')
  const command = page.getByRole('listbox',{name:'Skill commands'}).getByRole('option')
  await expect(command).toContainText('Study guide')
  await field.press('ArrowDown')
  await expect(command).toHaveAttribute('aria-selected','true')
  await field.press('Enter')
  await expect(field).toHaveValue('/study-guide ')
  await expect(command).toHaveCount(0)
  expect(await sends(app)).toEqual([])
})

test('forward Delete removes one complete reference and both kinds of sent link open their targets', async ({ app, page }) => {
  const field = await openNotes(page)
  const results = page.locator('.m50__list')
  await field.fill('@Seminar')
  await results.getByRole('option').filter({hasText:'Seminar notes'}).click()
  await field.pressSequentially('see @Planning')
  await results.getByRole('option').filter({hasText:'Planning'}).click()
  await expect(field).toHaveValue('@Seminar notes see @Planning ')
  await field.press('ControlOrMeta+a')
  await field.press('ArrowLeft')
  await field.press('Delete')
  await expect(field).toHaveValue('see @Planning ')
  await expect(page.locator('.cmp .m50-tok')).toHaveText('@Planning')
  await field.press('ControlOrMeta+a')
  await field.press('ArrowRight')
  await field.pressSequentially('and @Seminar')
  await results.getByRole('option').filter({hasText:'Seminar notes'}).click()
  await field.press('Enter')
  const references = page.locator('.turn.is-last .m50-tok--sent')
  await expect(references).toHaveText(['@Planning','@Seminar notes'])
  expect(await sends(app)).toMatchObject([{input:{mentions:[
    {type:'chat',id:'plan',title:'Planning'},{type:'material',id:expect.any(String),title:'Seminar notes'},
  ]}}])
  await references.last().click()
  const sheet = page.locator('.kb-aside__sheet')
  await expect(sheet).toContainText('Reference passage for the reading seminar.')
  await sheet.getByLabel('Close',{exact:true}).click()
  await references.first().click()
  await expect(page.locator('.ch-head h2')).toHaveText('Planning')
})

test('a folder narrows the new chat, and Agent mode refuses library references without losing the draft', async ({ app, page }) => {
  const field = page.locator('textarea.cmp__field')
  const folder = page.locator('.m50__o').filter({has:page.locator('[data-type=folder]')})
  await expect(page.locator('.cmp--home')).toHaveAttribute('data-context-ready','true')
  await page.locator('.hm-mode[data-v=agent]').click()
  await field.fill('Read @Seminar')
  await folder.click()
  await expect(page.locator('.toast')).toContainText('Choose Library or Materials')
  await expect(field).toHaveValue('Read @Seminar')
  await page.locator('.m50__o').filter({hasText:'Seminar notes'}).click()
  await field.press('Enter')
  await expect(page.locator('.toast').filter({hasText:'Remove the references'})).toBeVisible()
  await expect(field).toHaveValue('Read @Seminar notes ')
  expect(await sends(app)).toEqual([])
  await page.locator('.hm-mode[data-v=materials]').click()
  await field.pressSequentially('in @Seminar')
  await expect(folder).toHaveCount(1)
  const folderId = await folder.getAttribute('data-id')
  expect(folderId).toBeTruthy()
  await folder.click()
  await expect(page.locator('.cmp-focus')).toHaveText('Seminar')
  await field.press('Enter')
  await expect.poll(() => sends(app)).toMatchObject([{
    searchRules:{mode:'materials',sources_only:true,sources:[folderId]},
    input:{mentions:[{type:'material',title:'Seminar notes'}]},
  }])
})

studyTest('Wiki and Study tokens carry their own page identifiers into one new question', async ({ app, page }) => {
  // Use the real deck and note in the study library. The chat transport also
  // expects its sample passage in this same temporary library.
  await page.evaluate(async () => {
    const reply = await window.skaz.request({method:'POST',path:'/kb/materials/text',
      body:{folder_id:'fld-inbox',title:'Seminar notes',text:'Local fixture passage.',to_wiki:false}})
    if (!reply.ok) {throw new Error(reply.detail)}
  })
  await installChatBridge(app,page)
  await page.reload()
  await expect(page.locator('.cmp--home')).toHaveAttribute('data-context-ready','true')
  const field = page.locator('textarea.cmp__field')
  const menu = page.locator('.m50')
  const mentions: Array<{type:'page';title:string;id:string}> = []
  for (const [tab,title] of [['Wiki','Field notes'],['Study','Garden cards']] as const) {
    await field.pressSequentially('@' + title)
    await menu.getByRole('tab',{name:tab,exact:true}).click()
    const row = menu.getByRole('option').filter({hasText:title})
    await expect(row).toHaveCount(1)
    const id = await row.getAttribute('data-id')
    if (!id) {throw new Error('Missing reference identifier')}
    mentions.push({type:'page',title,id})
    await row.click()
  }
  await expect(field).toHaveValue('@Field notes @Garden cards ')
  await field.press('Enter')
  await expect.poll(() => sends(app)).toMatchObject([{input:{mentions}}])
})

test('reference list arrows return to search and a dropped file stays staged until confirmed', async ({ app, page, dir }) => {
  await page.getByLabel('Reference a material').click()
  const panel = page.locator('.a9')
  const search = panel.getByLabel('Find in your library')
  const item = panel.getByRole('option').filter({hasText:'Seminar notes'})
  await expect(item).toBeVisible()
  await search.press('ArrowDown')
  await expect(item).toBeFocused()
  await item.press('Enter')
  await expect(item).toHaveAttribute('aria-selected','true')
  await item.press('ArrowUp')
  await expect(search).toBeFocused()
  await panel.getByRole('tab',{name:'New material'}).click()
  const drop = panel.locator('.a9-drop')
  await drop.hover()
  const rect = await drop.boundingBox()
  if (!rect) {throw new Error('Missing file drop target')}
  const path = join(dir,'staged.txt')
  await writeFile(path,'Local file for the attachment panel.','utf8')
  const client = await page.context().newCDPSession(page)
  try {
    const x = Math.round(rect.x + rect.width / 2)
    const y = Math.round(rect.y + rect.height / 2)
    for (const type of ['dragEnter','dragOver','drop'] as const) {
      await client.send('Input.dispatchDragEvent',{type,x,y,data:{items:[],files:[path],dragOperationsMask:1}})
      if (type === 'dragOver') {await expect(drop).toHaveAttribute('data-over','true')}
    }
  } finally {await client.detach()}
  await expect(drop).toHaveAttribute('data-over','false')
  await expect(panel.locator('.a9__f')).toContainText('staged.txt')
  await expect(panel.getByText('Add and reference')).toBeEnabled()
  await panel.getByRole('tab',{name:'From library'}).click()
  await expect(item).toHaveAttribute('aria-selected','true')
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  await expect(page.locator('.cmp-mention')).toHaveCount(0)
  expect(await sends(app)).toEqual([])
})

test('Alt+Up respects the running step and Enter sends the plan before the accompanying text', async ({ app, page }) => {
  const field = await openNotes(page)
  await field.fill('New question')
  await field.press('Enter')
  // The fixture leaves this turn active until stopped. Wait for the official
  // user message, not the optimistic row displayed while sending.
  await expect(page.locator('.turn.is-last .msg--user[data-message-id] .q')).toHaveText('New question')
  await expect(page.locator('.cmp-go')).toHaveAccessibleName('Stop')
  const plan = page.locator('.pl53-inside')
  await plan.locator('.pl53-strip').press('Enter')
  const current = plan.locator('.pl53-r[data-st=run]')
  await expect(current).toContainText('Compare the passages')
  await expect(current.getByRole('button')).toHaveCount(0)
  const pending = plan.locator('.pl53-r[data-st=todo] .pl53-t')
  await plan.getByLabel('Reword step 4').press('Alt+ArrowUp')
  await expect(pending).toHaveText(['Share the results','Create a summary'])
  await plan.getByLabel('Reword step 3').press('Alt+ArrowUp')
  await expect(plan.locator('.pl53-r .pl53-t')).toHaveText([
    'Read the source','Compare the passages','Share the results','Create a summary',
  ])
  await plan.getByLabel('Reword step 4').press('Enter')
  await plan.getByLabel('Step 4',{exact:true}).fill('Write a short summary')
  await field.focus()
  await expect(pending.last()).toHaveText('Write a short summary')
  await field.fill('Include sources')
  await expect(page.locator('.ch-dock__status')).toContainText('Enter sends your message with the plan changes')
  await field.press('Enter')
  await expect.poll(() => sends(app)).toMatchObject([
    {chatId:'notes',input:{text:'New question'}},
    {chatId:'notes',mode:'steer',input:{text:[
      '[SKAZ plan changes]',
      'Move step 4 "Share the results" after "Compare the passages"',
      'Reword step 3 "Create a summary" to "Write a short summary"',
      'Please update the plan with your planning tool and follow the revised steps.',
    ].join('\n')}},
    {chatId:'notes',input:{text:'Include sources'}},
  ])
  await expect(field).toHaveValue('')
  await expect(plan.locator('.pl53-ft')).toContainText('Sent.')
  await expect(page.locator('.cmp-go')).toHaveAccessibleName('Stop')
  await page.locator('.cmp-go').click()
})

test('a replacement plan invalidates stale step edits without discarding the question', async ({ app, page }) => {
  const field = await openNotes(page)
  const plan = page.locator('.pl53-inside')
  await plan.locator('.pl53-strip').press('Enter')
  await plan.getByLabel('Reword step 3').press('Enter')
  const edit = plan.getByLabel('Step 3',{exact:true})
  await edit.fill('Outdated instruction')
  await edit.press('Enter')
  await field.fill('Keep this question')
  await expect(plan.getByText('Discard')).toBeVisible()
  const snapshot: object = await page.evaluate(async () => {
    const reply = await window.skaz.bbChat?.({op:'snapshot',chatId:'notes'})
    if (reply?.kind !== 'snapshot' || !reply.chat.plan) {throw new Error('Missing local plan')}
    const plan = {...reply.chat.plan,sourceSeq:reply.chat.plan.sourceSeq + 1,
      steps:[{text:'Examine the replacement source',status:'pending' as const}]}
    return {...reply,chat:{...reply.chat,plan}} satisfies BbChatResponse
  })
  // Notify the existing watch through the same IPC channel as a fresh BB plan.
  await app.evaluate(({ ipcMain, BrowserWindow }, { channels, snapshot }) => {
    ipcMain.removeHandler(channels.bbChat)
    ipcMain.handle(channels.bbChat, (_event, input: BbChatRequest) => {
      globalThis.paperChatHarness.paperBB.push(input)
      if (input.op === 'snapshot' && input.chatId === 'notes') {return snapshot}
      throw new Error('Only reading the replacement plan is expected.')
    })
    for (const win of BrowserWindow.getAllWindows()) {win.webContents.send(channels.bbChanged,'notes')}
  },{channels:CHANNELS,snapshot})
  // Wait for the four old rows to be replaced, then require exactly one new row.
  await expect(plan.locator('.pl53-r .pl53-t')).toHaveText(['Examine the replacement source'])
  await expect(page.locator('.toast')).toContainText('The agent replaced the plan')
  await expect(plan.getByText('Discard')).toHaveCount(0)
  await expect(page.locator('.ch-dock__status')).not.toContainText('plan changes')
  await expect(field).toHaveValue('Keep this question')
  expect(await sends(app)).toEqual([])
})

test('Context Branch opens a copy of the complete conversation and links back to the original', async ({ app, page }) => {
  await openNotes(page)
  await page.getByRole('button',{name:'Context 86% full'}).click()
  await page.getByRole('dialog',{name:'Context'}).getByRole('button',{name:'Branch'}).click()
  await expect(page.locator('.ch-head h2')).toHaveText('Branch of Reading notes')
  const questions = page.locator('.turn .msg--user .q')
  await expect(questions).toHaveText(['What is in my library?','Compare these'])
  const lineage = page.locator('.ch-lineage')
  await expect(lineage).toContainText('after message 4')
  await lineage.getByRole('button',{name:'Reading notes'}).click()
  await expect(page.locator('.ch-head h2')).toHaveText('Reading notes')
  await expect(lineage).toHaveCount(0)
  await expect(questions).toHaveText(['What is in my library?','Compare these'])
  expect(await sends(app)).toEqual([])
})

async function selectPassage(page: Page) {
  const text = page.locator('.msg--asst[data-message-id=notes-4] .kb-md').first()
  await text.scrollIntoViewIfNeeded()
  await text.evaluate(el => {
    const node = document.createTreeWalker(el,NodeFilter.SHOW_TEXT).nextNode()
    const selection = window.getSelection()
    if (!node || !selection) {throw new Error('Missing answer text')}
    const range = document.createRange()
    range.selectNodeContents(node)
    selection.removeAllRanges()
    selection.addRange(range)
    el.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}))
  })
  return page.getByRole('toolbar',{name:'Selection'})
}

test('Where from opens the original passage, Escape unpins it and That’s wrong keeps a separate draft', async ({ app, page }) => {
  const field = await openNotes(page)
  await field.fill('Keep this other draft')
  await (await selectPassage(page)).getByText('Where from?').click()
  const reader = page.locator('.kb-aside__sheet')
  await expect(reader.locator('.rd-tr .is-cited')).toContainText('Reference passage for the reading seminar.')
  await reader.getByLabel('Close',{exact:true}).click()
  const pin = page.locator('.pinbar')
  await expect(pin).toContainText('A comparison')
  await field.press('Escape')
  await expect(pin).toHaveCount(0)
  expect(await sends(app)).toEqual([])
  await (await selectPassage(page)).getByText('Focus on this').click()
  await pin.getByText('That’s wrong').click()
  await expect.poll(() => sends(app)).toMatchObject([{input:{
    text:'Это неверно: «A comparison». Проверь по источникам.',
    quotes:[{source:'chat',id:'notes',message_id:'notes-4',text:'A comparison'}],
  }}])
  await expect(pin).toHaveCount(0)
  await expect(field).toHaveValue('Keep this other draft')
})

test('direct Explain submits the selected quote once and the sent quote reveals the original answer', async ({ app, page }) => {
  await openNotes(page)
  await (await selectPassage(page)).getByText('Explain',{exact:true}).click()
  const quote = page.locator('.turn.is-last .selchip')
  await expect(quote).toHaveText('«A comparison»')
  expect(await sends(app)).toMatchObject([{input:{
    text:'Объясни подробнее: «A comparison»',
    quotes:[{source:'chat',id:'notes',message_id:'notes-4',text:'A comparison'}],
  }}])
  await quote.click()
  await expect(page.locator('.msg--asst[data-message-id=notes-4] .kb-md.flash')).toContainText('A comparison')
})

test('moving across blank paper leaves a trail and clicking sends a ripple across several cells', async ({ page }) => {
  // Keep the supplied drawing and the real animation clock. Choose a sparse
  // light sheet in this temporary profile so empty grid cells are transparent.
  await page.evaluate(() => localStorage.setItem('paper.look', JSON.stringify({
    motion:'full',theme:'light',animals:true,zoo:['butterfly'],zooSize:'s',zooCount:'few',
  })))
  await page.reload()
  await page.bringToFront()
  const stage = page.locator('.h8-zoo canvas')
  await expect.poll(() => stage.evaluate((cv: HTMLCanvasElement) => cv.width)).toBeGreaterThan(300)
  const point = await stage.evaluate((cv: HTMLCanvasElement) => {
    const ctx = cv.getContext('2d')
    if (!ctx) {throw new Error('Missing canvas context')}
    const bounds = cv.getBoundingClientRect()
    const cell = 12
    const ratio = cv.width / cv.clientWidth
    const image = ctx.getImageData(0,0,cv.width,cv.height)
    const transparent = (x: number,y: number) => image.data[
      (Math.floor(y * ratio) * cv.width + Math.floor(x * ratio)) * 4 + 3
    ] === 0
    // Sample the original 12 px grid. Keep the pointer clear of any animal
    // and of the home controls, including the center's interaction margin.
    const center = document.querySelector('.hm-center')?.getBoundingClientRect()
    for (let y = 90; y < cv.clientHeight - 90; y += cell * 3) {
      for (let x = 90; x < cv.clientWidth - 90; x += cell * 3) {
        const px = bounds.left + x
        const py = bounds.top + y
        if (center && px > center.left - 60 && px < center.right + 60 && py > center.top - 60 && py < center.bottom + 60) {continue}
        if (document.elementFromPoint(px,py) !== cv) {continue}
        let empty = true
        for (let i = -7; empty && i <= 7; i++) {
          for (let j = -7; j <= 7; j++) {
            if (!transparent(x + i * cell,y + j * cell)) {empty = false;break}
          }
        }
        if (empty) {return {x,y,px,py,cell,ratio}}
      }
    }
    throw new Error('No empty patch on the home sheet')
  })
  const painted = () => stage.evaluate((cv: HTMLCanvasElement, { x,y,cell,ratio }) => {
    const ctx = cv.getContext('2d')
    if (!ctx) {throw new Error('Missing canvas context')}
    const side = Math.ceil(11 * cell * ratio)
    const image = ctx.getImageData(Math.floor((x - 5.5 * cell) * ratio),Math.floor((y - 5.5 * cell) * ratio),side,side)
    let count = 0
    for (let i = 0; i < 11; i++) {
      for (let j = 0; j < 11; j++) {
        const offset = Math.floor((j + 0.5) * cell * ratio) * side + Math.floor((i + 0.5) * cell * ratio)
        if (image.data[offset * 4 + 3]) {count++}
      }
    }
    return count
  },point)
  await page.mouse.move(point.px,point.py)
  await expect.poll(painted,{intervals:[16,32]}).toBe(1)
  await page.mouse.click(point.px,point.py)
  await expect.poll(painted,{intervals:[16,32]}).toBeGreaterThan(8)
  await expect.poll(painted,{intervals:[32,64]}).toBe(0)
})
