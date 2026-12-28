import type { ElectronApplication, Page } from 'playwright'
import { CHANNELS } from '../../electron/channels'
import { captureChatDownloads, installDecisionCards, installSetupCards, installStudyAnswer } from './chatBridge'
import { chatTest as test, expect, studyTest } from './fixture'
import { chatMenu, showAllChats } from './navigate'

// chatTest replaces the provider and clipboard in a disposable main process.
function copied(app: ElectronApplication) {
  return app.evaluate(() => (globalThis as typeof globalThis & { paperCopied?: string }).paperCopied)
}

function decisions(app: ElectronApplication) {
  return app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(r => r.interactionId))
}

async function pressDecision(page: Page, title: string, key: 'Enter' | 'n') {
  const card = page.getByRole('group', { name: title, exact: true })
  // The keys belong to the card's own buttons, so a stray key elsewhere never grants or denies anything.
  await card.locator('.perm__title').click()
  await page.keyboard.press(key)
  await expect(card).toHaveCount(1)
  const button = card.locator(key === 'Enter' ? '[data-decision="once"]' : '[data-decision="deny"]')
  await expect(button).toBeEnabled()
  await button.focus()
  await page.keyboard.press(key)
  await expect(card).toHaveCount(0)
}

test('decision shortcuts ignore the editor, question and menu, then apply only to the first card', async ({ app, page }) => {
  await page.locator('.sd-list [data-chat-id=decision]').click()
  await expect(page.locator('.perm__title')).toHaveText('Use a tool?')
  const field = page.locator('.ch-dock .cmp__field')
  await field.press('n')
  await field.press('2')
  await expect(field).toHaveValue('n2')
  await page.getByLabel('Other answer').press('n')
  await expect(page.getByLabel('Other answer')).toHaveValue('n')
  await page.locator('.ch-head').getByLabel('More').click()
  const menu = page.getByRole('menu', { name: 'Chat actions' })
  await expect(menu).toBeVisible()
  await page.keyboard.press('n')
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await page.locator('.perm__title').click()
  await page.keyboard.press('2')
  expect(await decisions(app)).toEqual([])
  await pressDecision(page, 'Use a tool?', 'Enter')
  await expect(page.locator('.q53__opt').last()).toBeEnabled()
  // A number picks an option only while the question itself has the focus.
  await page.locator('.turn.is-last .msg--user .q').click()
  await page.keyboard.press('2')
  await expect(page.locator('.q53')).toHaveCount(1)
  await page.locator('.q53').press('2')
  await expect(page.locator('.turn.is-last')).toContainText('Thank you')
  await expect(field).toHaveValue('n2')
  await field.clear()
  expect(await decisions(app)).toEqual([
    { op: 'interactions.resolve', chatId: 'decision', interactionId: 'approve', decision: 'allow_once' },
    { op: 'interactions.answer', chatId: 'decision', interactionId: 'question',
      answers: [{ questionId: 'topic', selected: ['books'] }] },
  ])
})

test('N denies search and the wiki correction independently, with no search links', async ({ app, page }) => {
  await page.locator('.sd-list [data-chat-id=permissions]').click()
  await pressDecision(page, 'Search the web?', 'n')
  await expect(page.locator('.ap53__diff ins')).toHaveText('Second reading')
  await pressDecision(page, 'Fix “Correct the summary?” in wiki', 'n')
  await expect(page.locator('.turn.is-last .th')).toHaveAttribute('data-state', 'done')
  await expect(page.locator('.turn.is-last').getByText('Links', { exact: true })).toHaveCount(0)
  await page.locator('.turn.is-last .th__sum').click()
  await expect(page.locator('.calls .call__tag')).toHaveText(['Denied', 'Denied'])
  expect(await decisions(app)).toEqual([
    { op: 'product.decide', chatId: 'permissions', interactionId: 'web', decision: 'deny' },
    { op: 'product.decide', chatId: 'permissions', interactionId: 'fix', decision: 'deny' },
  ])
})

test('the agent adds a skill and an app only after a decision on each address', async ({ app, page }) => {
  await installSetupCards(app)
  await page.locator('.sd-list [data-chat-id=permissions]').click()
  const skill = page.getByRole('group', { name: 'Install this skill?', exact: true })
  await expect(skill).toContainText('https://github.com/example/skills/tree/main/lecture-brief')
  await expect(skill).toContainText('for all agents')
  const connection = page.getByRole('group', { name: 'Connect this app?', exact: true })
  await expect(connection).toContainText('https://notes.example.org/mcp')
  await expect(connection).toContainText('SKAZ has not verified the publisher')
  await expect(page.getByRole('button', { name: /Always allow/u })).toHaveCount(0)
  await page.screenshot({ path: test.info().outputPath('setup-cards.png') })
  await pressDecision(page, 'Connect this app?', 'n')
  await pressDecision(page, 'Install this skill?', 'Enter')
  await expect(page.locator('.turn.is-last .th')).toHaveAttribute('data-state', 'done')
  await page.locator('.turn.is-last .th__sum').click()
  const row = page.locator('.turn.is-last .calls li').filter({ hasText: 'Install a skill' })
  await page.screenshot({ path: test.info().outputPath('setup-history.png') })
  await row.getByRole('button', { name: 'Settings' }).click()
  await expect(page.getByRole('tab', { name: /^Skills/u })).toHaveAttribute('aria-selected', 'true')
  expect(await decisions(app)).toEqual([
    { op: 'product.decide', chatId: 'permissions', interactionId: 'app', decision: 'deny' },
    { op: 'product.decide', chatId: 'permissions', interactionId: 'skill', decision: 'allow' },
  ])
})

test('command, file, plan and folder cards respect the offered decisions and show a read-only trace', async ({ app, page }) => {
  await installDecisionCards(app, 'approvals')
  await page.locator('.sd-list [data-chat-id=decision]').click()
  await expect(page.locator('.ap53__cmd')).toContainText('python plan_reviews.py')
  await expect(page.getByRole('group', { name: 'Run a command?' })).toContainText('~/Anki/export')
  await pressDecision(page, 'Run a command?', 'Enter')
  const file = page.getByRole('group', { name: 'Change a file?' })
  await expect(file).toContainText('notes/fsrs.md')
  await expect(file.getByText('Allow once')).toBeVisible()
  await pressDecision(page, 'Change a file?', 'n')
  const plan = page.getByRole('group', { name: 'Approve the plan?' })
  await expect(plan).toContainText('Add 23 review dates')
  await expect(plan.getByText('Keep planning')).toBeVisible()
  await plan.getByRole('button', { name: /^Start/ }).click()
  await expect(plan).toHaveCount(0)
  const folder = page.getByRole('group', { name: 'Give access?' })
  await expect(folder).toContainText('Read ~/Anki/export')
  await expect(folder.getByRole('button')).toHaveCount(1)
  await expect(folder.getByText('Deny')).toBeEnabled()
  await folder.locator('.perm__title').click()
  await page.keyboard.press('Enter')
  await expect(folder).toBeVisible()
  await pressDecision(page, 'Give access?', 'n')
  await expect(page.locator('.th__ask')).toHaveCount(0)
  // The simulated requests name no message, so their outcome is listed after the conversation.
  const earlier = page.locator('details').filter({ hasText: 'Earlier activity without a linked message' })
  await earlier.locator('summary').click()
  await expect(earlier.locator('li')).toHaveText([/· Allowed once$/u, /· Denied$/u, /· Allowed once$/u, /· Denied$/u])
  await expect(earlier.locator('li').first()).toContainText('Counts the review dates')
  await expect(earlier.getByRole('button')).toHaveCount(0)
  expect(await decisions(app)).toEqual(['command', 'file', 'plan', 'grant'].map(id => ({
    op: 'interactions.resolve', chatId: 'decision', interactionId: id, decision: id === 'file' || id === 'grant' ? 'deny' : 'allow_once',
  })))
})

test('multiple questions require complete answers and submit the final selection in a single request', async ({ app, page }) => {
  await installDecisionCards(app, 'questions')
  await page.locator('.sd-list [data-chat-id=decision]').click()
  const form = page.locator('.th__ask form')
  const topics = form.locator('.q53').filter({ hasText: 'Which topics?' })
  const format = form.locator('.q53').filter({ hasText: 'Which format?' })
  const send = form.getByRole('button', { name: 'Send' })
  await expect(form.locator('.q53')).toHaveCount(3)
  await expect(send).toBeDisabled()
  await topics.press('1')
  await topics.getByText('Books').click()
  await topics.press('3')
  await topics.press('3')
  await expect(topics.locator('[aria-pressed=true] .q53__l')).toHaveText(['Plants', 'Books'])
  await expect(send).toBeDisabled()
  await format.press('1')
  await expect(send).toBeEnabled()
  await format.press('2')
  await expect(format.locator('[aria-pressed=true] .q53__l')).toHaveText(['Test'])
  const other = format.getByLabel('Other answer')
  await other.fill('   ')
  await expect(format.locator('[aria-pressed=true]')).toHaveCount(0)
  await expect(send).toBeDisabled()
  await other.press('Enter')
  await other.fill('Reading guide')
  await format.getByText('Cards', { exact: true }).click()
  await expect(other).toHaveValue('')
  await other.fill('Outline')
  expect(await decisions(app)).toEqual([])
  await send.click()
  await expect(form).toHaveCount(0)
  expect(await decisions(app)).toEqual([{ op: 'interactions.answer', chatId: 'decision', interactionId: 'review', answers: [
    { questionId: 'topics', selected: ['plants', 'books'] },
    { questionId: 'format', selected: [], freeText: 'Outline' },
  ] }])
})

test('export sends each format intact to copy and download, and cancellation keeps the selection', async ({ app, page }) => {
  await captureChatDownloads(app)
  await page.locator('.sd-list [data-chat-id=notes]').click()
  const dialog = page.getByRole('dialog', { name: 'Export chat' })
  const download = dialog.getByRole('button', { name: 'Download' })
  const saved = () => app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(r => r.op === 'save-text'))
  const files = []
  for (const [label, format] of [['Plain text', 'text'], ['Markdown', 'markdown'], ['Quotes only', 'quotes']] as const) {
    const text = 'Reading notes · ' + format
    const file = { op: 'save-text', file: { suggested_name: 'notes.md', text } }
    await chatMenu(page, 'Export')
    await dialog.getByText(label, { exact: true }).click()
    await dialog.getByRole('button', { name: 'Copy' }).click()
    await expect(dialog).toHaveCount(0)
    await expect.poll(() => copied(app)).toBe(text)
    await chatMenu(page, 'Export')
    await dialog.getByText(label, { exact: true }).click()
    if (format === 'text') {
      await download.click()
      files.push(file)
      await expect.poll(saved).toEqual(files)
      await expect(dialog.getByRole('radio', { name: /Plain text/ })).toBeChecked()
    }
    await download.click()
    files.push(file)
    await expect(dialog).toHaveCount(0)
    expect(await saved()).toEqual(files)
  }
})

test('Finder cancels rename and group deletion, copies both chats, archives and restores only them', async ({ app, page }) => {
  await showAllChats(page)
  const notes = page.locator('.sd-list [data-chat-id=notes]')
  const long = page.locator('.sd-list [data-chat-id=long]')
  const actions = page.getByRole('toolbar', { name: 'Selection actions' })
  await notes.press('F2')
  const name = page.locator('.paper-rename input')
  await expect(name).toHaveValue('Reading notes')
  await name.fill('Discard this')
  await name.press('Escape')
  await expect(name).toHaveCount(0)
  await expect(notes).toContainText('Reading notes')
  async function selectBoth() {
    await notes.click({ modifiers: ['ControlOrMeta'] })
    await long.click({ modifiers: ['ControlOrMeta'] })
    await expect(actions).toContainText('2 selected')
  }
  await selectBoth()
  await long.press('ControlOrMeta+c')
  await expect.poll(() => copied(app)).toBe('Reading notes · markdown\n\nLong conversation · markdown')
  await expect(actions.getByText('Archive', {exact:true})).toBeEnabled()
  const listRequests = () => app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(r => r.op === 'list').length)
  const previous = await listRequests()
  await app.evaluate(({BrowserWindow}, channel) => {
    for (const window of BrowserWindow.getAllWindows()) {window.webContents.send(channel)}
  }, CHANNELS.paperSession)
  await expect.poll(listRequests).toBeGreaterThan(previous)
  await expect(actions).toContainText('2 selected')
  await long.press('Delete')
  await page.getByRole('dialog', { name: 'Delete 2 chats permanently?' }).getByText('Cancel').click()
  await expect(actions).toContainText('2 selected')
  await actions.getByText('Archive', { exact: true }).click()
  await expect(actions).toHaveCount(0)
  await expect(notes.locator('.n')).toHaveText('archived')
  await expect(long.locator('.n')).toHaveText('archived')
  await selectBoth()
  await actions.getByText('Restore', { exact: true }).click()
  await expect(actions).toHaveCount(0)
  await expect(notes.locator('.n')).toHaveCount(0)
  await expect(long.locator('.n')).toHaveCount(0)
  expect(await app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(r =>
    ['archive', 'restore', 'deleteArchived', 'rename'].includes(r.op ?? '')))).toMatchObject([
    { op: 'archive', chatId: 'notes' }, { op: 'archive', chatId: 'long' },
    { op: 'restore', chatId: 'notes' }, { op: 'restore', chatId: 'long' },
  ])
})

test('Finder selects all paged chats, cancels and applies copy and archive to the filtered result only', async ({ app, page }) => {
  await showAllChats(page)
  const search = page.getByRole('searchbox', { name: 'Search chats' })
  const list = page.locator('.sd-list')
  const rows = list.locator('[data-chat-id]')
  const notes = list.locator('[data-chat-id=notes]')
  const actions = page.getByRole('toolbar', { name: 'Selection actions' })
  const archive = actions.getByRole('button', { name: 'Archive', exact: true })
  const changes = () => app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(r =>
    r.op === 'archive' || r.op === 'restore' || r.op === 'deleteArchived'))
  await expect(notes).toBeVisible()
  await expect(list.locator('[data-chat-id=legacy]')).toBeVisible()
  const initial = await rows.count()
  await notes.press('ControlOrMeta+a')
  await expect(actions).toContainText('64 selected')
  await expect(rows).toHaveCount(initial)
  await expect(list.locator('[data-chat-id=distant]')).toHaveCount(0)
  // Decision and Permissions are still active. Reject the whole batch before writing.
  await archive.click()
  await expect(page.getByText('Stop active chats or remove them from the selection first.')).toBeVisible()
  expect(await changes()).toEqual([])
  await page.keyboard.press('Escape')
  await expect(actions).toHaveCount(0)
  await expect(list.locator('[aria-selected=true]')).toHaveCount(0)

  await search.fill('Reading')
  await expect(list.locator('[data-chat-id=long]')).toHaveCount(0)
  await expect(notes).toBeVisible()
  await search.press('ControlOrMeta+a')
  await expect(actions).toHaveCount(0)
  await notes.press('ControlOrMeta+a')
  await page.keyboard.press('ControlOrMeta+c')
  await expect(actions).toContainText('56 selected')
  const numbers = Array.from({ length: 55 }, (_, i) => i + 1)
  const expected = ['Reading notes', ...numbers.map(n => 'Reading ' + n)]
  await expect.poll(() => copied(app)).toBe(expected.map(title => title + ' · markdown').join('\n\n'))
  await expect(list.locator('[data-chat-id=list55]')).toHaveCount(0)
  await expect(archive).toBeEnabled()
  await notes.press('Delete')
  await page.getByRole('dialog', { name: 'Delete 56 chats permanently?' }).getByText('Cancel').click()
  expect(await changes()).toEqual([])
  await archive.click()
  await expect(actions).toHaveCount(0)
  await expect(notes.locator('.n')).toHaveText('archived')
  await expect(search).toHaveValue('Reading')
  await notes.press('ControlOrMeta+a')
  await expect(actions).toContainText('56 selected')
  await actions.getByRole('button', { name: 'Restore', exact: true }).click()
  await expect(actions).toHaveCount(0)
  await expect(notes.locator('.n')).toHaveCount(0)
  await expect(search).toHaveValue('Reading')
  const ids = ['notes', ...numbers.map(n => 'list' + n)]
  expect(await changes()).toMatchObject(['archive', 'restore'].flatMap(op => ids.map(chatId => ({ op, chatId }))))
  await notes.press('ControlOrMeta+a')
  await expect(actions).toContainText('56 selected')
  await app.evaluate(({BrowserWindow}, channel) => {
    for (const window of BrowserWindow.getAllWindows()) {window.webContents.send(channel)}
  }, CHANNELS.paperSession)
  await expect(actions).toHaveCount(0)
  await expect(notes).not.toBeFocused()
  await page.keyboard.press('Delete')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await notes.press('ControlOrMeta+a')
  await expect(actions).toContainText('56 selected')
  await search.fill('Distant')
  await expect(list.locator('[data-chat-id=distant]')).toBeVisible()
  await expect(actions).toHaveCount(0)
  await expect(list.locator('[aria-selected=true]')).toHaveCount(0)
})

test('a title that mentions a branch stays as stored and no Branch action is offered', async ({ page }) => {
  const title = 'Branch of Branch of Reading notes'
  await page.evaluate(name => window.skaz.bbChat?.({ op: 'rename', chatId: 'notes', title: name }), title)
  await showAllChats(page)
  await page.getByRole('searchbox', { name: 'Search chats' }).fill('Reading notes')
  await expect(page.locator('.sd-list [data-chat-id=notes] .t')).toHaveText(title)
  await page.locator('.sd-list [data-chat-id=notes]').press('ControlOrMeta+Enter')
  await expect(page.locator('.ch-head h2')).toHaveText(title)
  await expect(page.getByRole('tablist', { name: 'Open chats' }).getByRole('tab')).toHaveText(title)
  await page.locator('.ch-head').getByLabel('More').click()
  const menu = page.getByRole('menu', { name: 'Chat actions' })
  await expect(menu).toBeVisible()
  await expect(menu).not.toContainText(/branch/iu)
  await expect(page.locator('.ch').getByRole('button', { name: /^branch/iu })).toHaveCount(0)
  await expect(page.locator('[data-tip*="branch" i]')).toHaveCount(0)
  await expect(page.locator('.turn .msg--user .q')).toHaveText(['What is in my library?', 'Compare these'])
})

test('removing the middle message and sending the last leaves the first queued', async ({ app, page }) => {
  await page.locator('.cmp--home .cmp__field').fill('New question')
  await page.locator('.cmp--home .cmp-go').click()
  await expect(page.locator('.tx-caret')).toBeVisible()
  const field = page.locator('.ch-dock .cmp__field')
  const rows = page.locator('.qu__row')
  const first = 'First follow-up ' + 'a very long question '.repeat(16).trim()
  const questions = [first, 'Remove this ' + 'x'.repeat(512), 'Send this']
  for (const [index, text] of questions.entries()) {
    await field.fill(text)
    // Until the model and focus of the new chat are known, Enter keeps the text and says to try again.
    await expect(page.locator('.ch-dock .cmp-go')).toBeEnabled()
    await field.press('Enter')
    await expect(page.locator('.qu__n')).toHaveText(String(index + 1))
    await expect(field).toHaveValue('')
  }
  await expect(page.locator('.qu__peek')).toHaveText(first)
  await page.locator('.qu__head').click()
  await expect(rows.locator('.tx')).toHaveText(questions)
  const list = page.locator('.qu__fold ol')
  // Check before Playwright can scroll a clipped action into view.
  expect(await list.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
  await expect(rows.first().getByLabel('Send now')).toBeInViewport({ratio: 1})
  await expect(rows.first().getByLabel('Remove')).toBeInViewport({ratio: 1})
  await rows.nth(1).getByLabel('Remove').click()
  await expect(rows.locator('.tx')).toHaveText([first, 'Send this'])
  await expect(list).toHaveJSProperty('scrollLeft', 0)
  await expect(rows.first().locator('.ix')).toBeInViewport({ratio: 1})
  await expect(rows.locator('.ix')).toHaveText(['1', '2'])
  await rows.last().getByLabel('Send now').click()
  await expect(page.locator('.turn.is-last .q')).toHaveText('Send this')
  await expect(page.locator('.turn.is-last')).toContainText('Queued answer')
  await expect(page.locator('.qu__n')).toHaveText('1')
  await expect(page.locator('.qu__peek')).toHaveText(first)
  const requests = await app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(r => r.chatId === 'new-question'))
  const ids = requests.flatMap(r => r.op === 'send' && 'requestId' in r ? [r.requestId] : [])
  expect(new Set(ids).size).toBe(3)
  expect(requests.filter(r => r.op === 'queueSend' || r.op === 'queueDelete')).toMatchObject([
    { op: 'queueDelete', queuedId: ids[1] }, { op: 'queueSend', queuedId: ids[2] },
  ])
})

test('the local archive exports the actual conversation and no quotes, without using BB export', async ({ app, page }) => {
  await captureChatDownloads(app)
  await showAllChats(page)
  await page.locator('.sd-list [data-chat-id=legacy]').click()
  await expect(page.locator('.ch-dock')).toContainText('This chat is read-only')
  const dialog = page.getByRole('dialog', { name: 'Export chat' })
  const save = dialog.getByRole('button', { name: 'Download' })
  const captured = () => app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(r => r.op === 'save-text'))
  for (const format of ['Markdown', 'Plain text', 'Quotes only']) {
    await chatMenu(page, 'Export')
    await dialog.getByText(format, { exact: true }).click()
    await save.click()
    if (format === 'Markdown') {
      await expect.poll(captured).toHaveLength(1)
      await save.click()
    }
    await expect(dialog).toHaveCount(0)
  }
  const markdown = { suggested_name: 'Earlier discussion.md',
    text: expect.stringMatching(/^# Earlier discussion\n[\s\S]*## You[^\n]*\n\nShow the observations[\s\S]*## Assistant[^\n]*\n\nSaved observations/) }
  expect(await captured()).toMatchObject([
    { file: markdown }, { file: markdown },
    { file: { suggested_name: 'Earlier discussion.txt', text: 'You: Show the observations\n\nAssistant: Saved observations\n' } },
    { file: { suggested_name: 'Earlier discussion - Quotes.md', text: '' } },
  ])
  expect(await app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(r => r.op === 'export'))).toEqual([])
})

test('overview opens the linked conversation while the sidebar search still filters it out', async ({ app, page }) => {
  await app.evaluate(() => {
    const add = globalThis.paperChatHarness.addEditQuestion
    if (!add) {throw new Error('Missing question fixture')}
    add({ text: 'Compare @Reading notes', mentions: [{ type: 'chat', id: 'notes', title: 'Reading notes' }], attachments: [], quotes: [] })
  })
  await showAllChats(page)
  await page.getByRole('searchbox', { name: 'Search chats' }).fill('New question')
  await page.locator('.sd-list [data-chat-id="new-question"]').click()
  await expect(page.locator('.sd-list [data-chat-id=notes]')).toHaveCount(0)
  await chatMenu(page, 'Chat overview')
  const links = page.locator('.kb-aside__sheet .ov-list .ref')
  await expect(links).toHaveText(['Reading notes'])
  await links.click()
  await expect(page.locator('.ch-head h2')).toHaveText('Reading notes')
  await expect(page.locator('.turn.is-last .q')).toHaveText('Compare these')
  await expect(links).toHaveCount(0)
})

studyTest('trace and overview open real linked items and created results, and Not now leaves the wiki unchanged', async ({ app, page }) => {
  await installStudyAnswer(app, page)
  const chat = page.locator('.sd-list').getByText('Early observations', { exact: true })
  const sheet = page.locator('.kb-aside__sheet')
  const close = sheet.getByLabel('Close', { exact: true })
  const deck = sheet.locator('.sm-aside')
  const passage = 'Reference passage for the reading seminar.'
  await chat.click()
  const trace = page.locator('.turn.is-last .th__sum')
  await expect(trace).toContainText('1 failed')
  await trace.click()
  await expect(page.locator('.call[data-state=error] .call__tag')).toHaveText('Failed')
  await page.getByRole('button', { name: 'Read seminar notes' }).click()
  await expect(sheet.locator('.rd-tr')).toContainText(passage)
  await close.click()
  await trace.click()
  await chatMenu(page, 'Chat overview')
  await sheet.getByText('Seminar notes', { exact: true }).click()
  await expect(sheet.locator('.rd-tr')).toContainText(passage)
  await close.click()
  await chatMenu(page, 'Chat overview')
  await sheet.getByText('Field notes', { exact: true }).click()
  await expect(sheet.locator('.wk-body')).toContainText('The iris has three petals and three sepals.')
  await close.click()
  const proposal = page.locator('.x-note').filter({ hasText: 'A change to' })
  await expect(proposal.getByText('Apply', { exact: true })).toBeEnabled()
  await proposal.getByText('Not now').click()
  await expect(proposal).toHaveCount(0)
  await page.locator('.x-note').getByText('Open deck', { exact: true }).click()
  await expect(deck.locator('h2')).toHaveText('Garden cards')
  await expect(deck.locator('.sm-cards li')).toHaveCount(6)
  await close.click()
  await page.locator('[data-rail=chats]').click()
  await chat.click()
  await chatMenu(page, 'Chat overview')
  await expect(sheet.getByText('Created here')).toBeVisible()
  await sheet.getByText('Garden cards', { exact: true }).click()
  await expect(deck.locator('h2')).toHaveText('Garden cards')
  await expect(deck.locator('.sm-cards li')).toHaveCount(6)
  await close.click()
  await page.locator('[data-rail=chats]').click()
  await chat.click()
  await chatMenu(page, 'Chat overview')
  await sheet.getByText('Fix for «Field notes»', { exact: true }).click()
  await expect(page.locator('.wk-page .pg-title')).toHaveText('Field notes')
  await expect(page.locator('.wk-page')).toContainText('The iris has three petals and three sepals.')
  await expect(page.locator('.wk-page')).not.toContainText('An iris has three blue petals and three sepals.')
  expect(await app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(r => r.op === 'send'))).toEqual([])
})
