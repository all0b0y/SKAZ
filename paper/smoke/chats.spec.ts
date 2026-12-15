import type { ElectronApplication } from 'playwright'
import { chatTest as test, expect } from './fixture'

declare global {
  interface Window {
    stopObservingText(): Array<number>
    stopWatchingBlocks(): { shift: number; frames: Array<string> }
  }
}

async function expectTimings(app: ElectronApplication, metrics: Array<string>) {
  await expect.poll(async () => {
    const samples = await app.evaluate(() => globalThis.paperChatHarness.paperChatMetrics)
    for (const sample of samples) {
      expect(Object.keys(sample).sort()).toEqual(['metric', 'ms'])
      expect(Number.isFinite(sample.ms)).toBe(true)
      expect(sample.ms).toBeGreaterThanOrEqual(0)
    }
    return samples.map(sample => sample.metric)
  }, { timeout: 8000 }).toEqual(expect.arrayContaining(metrics))
}

// Isolated BB provider boundary in ./fixture. The renderer, IPC, library,
// Finder selection, clipboard, dialogs and navigation use the actual app.
test('chat tabs, sidebar search and Finder navigation [perf:P04] [perf:P32]', async ({ page }) => {
  const list = page.locator('.sd-list')
  const search = page.getByRole('searchbox', { name: 'Search chats' })
  await expect(list.getByText('Reading notes', { exact: true })).toBeVisible()
  await expect(list.getByText('Distant title')).toHaveCount(0)
  await search.fill('Distant')
  await expect(list.getByText('Distant title')).toBeVisible()
  await search.clear()
  const notes = list.getByText('Reading notes', { exact: true })
  await notes.click()
  await expect(page.locator('.ch-head h2')).toHaveText('Reading notes')
  await list.getByText('Long conversation', { exact: true }).click()
  const tabs = page.getByRole('tablist', { name: 'Open chats' })
  await expect(tabs.getByRole('tab')).toHaveCount(2)
  await tabs.getByLabel('Close Long conversation').click()
  await expect(page.locator('.ch-head h2')).toHaveText('Reading notes')
  await tabs.getByLabel('New chat').click()
  await expect(page.locator('.cmp--home')).toBeVisible()
  await tabs.getByRole('tab', { name: /Reading notes/ }).click()
  await page.locator('.sd-head').getByLabel('New chat').click()
  await expect(page.locator('.cmp--home')).toBeVisible()
  const first = list.locator('[data-chat-id=notes]')
  await first.focus()
  await first.press('ArrowDown')
  await expect(list.locator('.sd-row:focus')).not.toHaveAttribute('data-chat-id', 'notes')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Space')
  await expect(page.locator('.ch-head h2')).toHaveText('Reading notes')
  await first.click({ modifiers: ['ControlOrMeta'] })
  await list.getByText('Long conversation', { exact: true }).click({ modifiers: ['ControlOrMeta'] })
  const actions = page.getByRole('toolbar', { name: 'Selection actions' })
  await expect(actions).toContainText('2 selected')
  await actions.getByLabel('Clear selection').click()
  await expect(actions).toHaveCount(0)
  await first.focus()
  await first.press('Shift+ArrowDown')
  await expect(actions).toContainText('2 selected')
  await page.keyboard.press('Escape')
  await expect(actions).toHaveCount(0)
})

test('loads more chat rows and earlier turns on demand [perf:P05] [perf:P06]', async ({ page, app }) => {
  const list = page.locator('.sd-list')
  await expect(list.getByText('Reading notes')).toBeVisible()
  await list.evaluate(node => { node.scrollTop = node.scrollHeight })
  await expect(list.getByText('Distant title')).toHaveCount(1)
  await list.getByText('Long conversation').click()
  const history = page.locator('.ch-scroll')
  await expect(history.getByText('Question 150', { exact: true })).toBeVisible()
  await expect(history.getByText('Question 1', { exact: true })).toHaveCount(0)
  const calls = await app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(row => row.op === 'snapshot' && row.chatId === 'long').length)
  expect(calls).toBe(1)
  const before = await history.locator('.turn').count()
  await history.hover()
  await page.mouse.wheel(0, -100_000)
  await expect.poll(() => history.locator('.turn').count()).toBeGreaterThan(before)
  await page.keyboard.press('ControlOrMeta+f')
  const find = page.getByLabel('Find in this chat')
  await find.fill('Question 1')
  await expect(history.getByText('Question 1', { exact: true })).toBeVisible()
  await expect(page.locator('.ch-find__n')).toHaveText('1 / 62')
  await page.locator('.ch-find').getByLabel('Next').click()
  await expect(page.locator('.ch-find__n')).toHaveText('2 / 62')
  await page.locator('.ch-find').getByLabel('Previous').click()
  await expect(page.locator('.ch-find__n')).toHaveText('1 / 62')
  await find.press('Shift+Enter')
  await expect(page.locator('.ch-find__n')).toHaveText('62 / 62')
  await find.press('Enter')
  await find.press('Escape')
  await expect(find).toHaveCount(0)
  await expect(history.locator('.turn')).toHaveCount(150)
  await page.locator('.ch-rail').getByLabel('Answer 2', { exact: true }).click()
  await expect(history.getByText('Question 2', { exact: true })).toBeInViewport()
  await page.locator('.cmp-latest:visible').first().click()
  await expect(history.getByText('Answer 150', { exact: true })).toBeInViewport()
})

test('actions on an answer, work trace, source, copy, edit and overview', async ({ page, app }) => {
  await page.locator('.sd-list').getByText('Reading notes').click()
  const answer = page.locator('.turn.is-last')
  await expect(answer).toContainText('Compare these')
  const trace = page.locator('.th__sum').first()
  await trace.click()
  await expect(trace).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('.calls .call').first()).toBeVisible()
  await trace.click()
  await answer.locator('.msg--user').hover()
  await answer.getByLabel('Copy question').click()
  await expect.poll(() => app.evaluate(() => (globalThis as typeof globalThis & { paperCopied?: string }).paperCopied)).toBe('Compare these')
  await answer.getByLabel('Copy answer').click()
  await expect.poll(() => app.evaluate(() => (globalThis as typeof globalThis & { paperCopied?: string }).paperCopied)).toContain('A comparison')
  await answer.locator('.msg--user').hover()
  await answer.getByLabel('Edit question').click()
  const edit = page.getByLabel('Edit message')
  await expect(edit).toHaveValue('Compare these')
  await edit.fill('A new version')
  await page.locator('.edit').getByText('Cancel').click()
  await expect(answer).toContainText('Compare these')
  await answer.getByLabel('Retry', { exact: true }).click()
  await expect(edit).toHaveValue('Compare these')
  await edit.press('Escape')
  const own = answer.locator('.kb-cite.is-own').last()
  await expect(own).toHaveText('own')
  await expect(own).toHaveAttribute('title', 'The agent’s own knowledge, not from your library')
  await page.getByLabel('Chat overview').click()
  const aside = page.locator('.kb-aside__sheet')
  await expect(aside).toContainText('Used sources')
  await aside.getByText('Edit', { exact: true }).click()
  await expect(page.locator('.pop')).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByLabel('Chat overview').click()
  await aside.getByLabel('Close', { exact: true }).click()
  await page.locator('.ch-head').getByLabel('Find in chat').click()
  await page.getByLabel('Close find').click()
  await answer.locator('.s54-sum').click()
  await answer.locator('.s54-t').first().click()
  await expect(page.locator('.kb-app')).toHaveAttribute('data-aside', 'open')
  await page.keyboard.press('Escape')
  await page.locator('.kb-cite[data-material]').first().click()
  await expect(page.locator('.kb-app')).toHaveAttribute('data-aside', 'open')
  await page.keyboard.press('Escape')
  await answer.getByLabel('Save to wiki').click()
  await page.getByRole('button', { name: /New page.*Compare these/ }).click()
  await expect(answer.getByRole('link', { name: 'Compare these' })).toBeVisible()
  await expect(page.locator('.ch-head')).toBeVisible()
})

test('selection in an answer pins the source to the message field', async ({ page }) => {
  await page.locator('.sd-list').getByText('Reading notes').click()
  const answer = page.locator('.turn.is-last .kb-md').first()
  await answer.evaluate(node => {
    const walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
    let text = walk.nextNode()
    while (text && !text.textContent?.includes('A comparison')) {text = walk.nextNode()}
    if (!text) {throw new Error('Missing fixture answer')}
    const range = document.createRange()
    range.selectNodeContents(text)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
    node.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
  })
  const tools = page.getByRole('toolbar', { name: 'Selection' })
  await expect(tools.getByText('Where from?')).toBeVisible()
  await expect(tools.getByText('Explain')).toBeVisible()
  await tools.getByText('Focus on this').click()
  await expect(page.locator('.pinbar')).toContainText('A comparison')
  await page.locator('.pinbar').getByLabel('Clear selection').click()
  await expect(page.locator('.pinbar')).toHaveCount(0)
})

test('dragging upwards across an earlier toolbar selects only paragraphs two through four', async ({ page }) => {
  const lines = [
    'Four stages of a reading session.',
    'Choose a passage and read it carefully.',
    'Compare the two main ideas in the text.',
    'Write a short summary of what you learned.',
  ]
  await page.locator('.cmp--home .cmp__field').fill(lines.join('\n\n'))
  await page.locator('.cmp--home .cmp-go').click()
  const paragraphs = page.locator('.turn.is-last .msg--asst .kb-md p')
  await expect(paragraphs).toHaveCount(4)
  await paragraphs.nth(2).scrollIntoViewIfNeeded()
  const points = await paragraphs.evaluateAll(rows => rows.map(row => {
    const range = document.createRange()
    range.selectNodeContents(row)
    const rect = range.getBoundingClientRect()
    return { left:rect.left + 1, right:rect.right - 1, y:rect.top + rect.height / 2 }
  }))
  const [,second,third,fourth] = points
  if (!second || !third || !fourth) {throw new Error('Missing answer paragraphs')}
  const tools = page.getByRole('toolbar', {name:'Selection'})
  await page.mouse.move(third.left,third.y)
  await page.mouse.down()
  await page.mouse.move(third.left + 120,third.y,{steps:8})
  await page.mouse.up()
  await expect(tools).toBeVisible()
  const previous = await tools.boundingBox()
  if (!previous) {throw new Error('Missing toolbar')}
  await page.mouse.move(fourth.right,fourth.y)
  await page.mouse.down()
  await expect(tools).toBeHidden({ timeout:1000 })
  await page.mouse.move(previous.x + previous.width / 2, previous.y + previous.height / 2,{steps:12})
  await expect(tools).toBeHidden()
  await page.mouse.move(second.left,second.y,{steps:8})
  await page.mouse.up()
  await expect(tools).toBeVisible()
  const selection = await page.evaluate(() => {
    const selected = window.getSelection()!
    return {text:selected.toString().replaceAll(/\s+/g,' ').trim(),bottom:selected.getRangeAt(0).getBoundingClientRect().bottom}
  })
  expect(selection.text).toBe(lines.slice(1).join(' '))
  await expect(tools).toHaveCSS('user-select','none')
  expect((await tools.boundingBox())?.y).toBeGreaterThanOrEqual(selection.bottom)
  await tools.getByText('Focus on this').click()
  await expect(page.locator('.pinbar')).toContainText('Choose a passage')
})

test('editing replaces the only open tab under its old title and archives the original after sending', async ({ page, app }) => {
  await page.locator('.sd-list').getByText('Reading notes').click()
  const tabs = page.getByRole('tablist', { name: 'Open chats' })
  const question = page.locator('.turn.is-last .msg--user')
  await question.hover()
  await question.getByLabel('Edit question').click()
  await page.getByLabel('Edit message').fill('Compare a different pair')
  await page.locator('.edit').getByRole('button', { name: 'Send', exact: true }).click()
  await expect(question).toContainText('Compare a different pair')
  await expect(page.locator('.ch-head h2')).toHaveText('Reading notes')
  await expect(tabs.getByRole('tab')).toHaveCount(1)
  await expect(tabs.getByRole('tab', { selected: true })).toHaveText('Reading notes')
  await expect(page.locator('.ch-lineage')).toHaveCount(0)
  await expect(page.locator('body')).not.toContainText('Branch')
  const changes = await app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(r =>
    r.op === 'fork' || r.op === 'send' || r.op === 'archive'))
  expect(changes).toMatchObject([{ op: 'fork', chatId: 'notes' }, { op: 'send' }, { op: 'archive', chatId: 'notes' }])
  expect(changes[1]?.chatId).not.toBe('notes')
  await expect.poll(() => page.evaluate(() => localStorage.getItem('paper.openChatIds'))).toBe(JSON.stringify([changes[1]?.chatId]))
  const original = page.locator('.sd-list [data-chat-id=notes]')
  await expect(original).toContainText('archived')
  await original.click()
  await expect(page.locator('.arch')).toContainText('This chat is archived')
  await expect(question).toContainText('Compare these')
  await page.locator('.arch').getByText('Restore', { exact: true }).click()
  await expect(page.locator('.arch')).toHaveCount(0)
  await expect(question).toContainText('Compare these')
})

test('export formats, archive, restore, rename and permanent delete confirmation', async ({ page, app }) => {
  const notes = page.locator('.sd-list').getByText('Reading notes')
  await notes.click()
  const more = page.locator('.ch-head').getByLabel('More')
  const menu = page.getByRole('menu', { name: 'Chat actions' })
  const exportDialog = page.getByRole('dialog', { name: 'Export chat' })
  for (const format of ['Markdown', 'Plain text', 'Quotes only']) {
    await page.locator('.ch-head').getByLabel('Export').click()
    await exportDialog.getByText(format).click()
    await exportDialog.getByText('Copy').click()
    await expect(exportDialog).toHaveCount(0)
    await expect.poll(() => app.evaluate(() => (globalThis as typeof globalThis & { paperCopied?: string }).paperCopied)).toContain('Reading notes')
  }
  await more.click()
  await menu.getByText('Export').click()
  await exportDialog.getByText('Cancel').click()
  await more.click()
  await menu.getByText('Find in chat').click()
  await page.getByLabel('Close find').click()
  await more.click()
  await menu.getByText('Archive chat').click()
  await expect(page.locator('.arch')).toContainText('This chat is archived')
  await page.locator('.arch').getByText('Delete').click()
  await page.getByRole('dialog').getByText('Cancel').click()
  await page.locator('.arch').getByText('Restore', { exact: true }).click()
  await expect(page.locator('.ch-dock .cmp')).toBeVisible()
  await notes.click({ button: 'right' })
  await page.getByRole('menu').getByText('Rename').click()
  await page.locator('.paper-rename input').fill('Revised notes')
  await page.locator('.paper-rename input').press('Enter')
  await expect(page.locator('.ch-head h2')).toHaveText('Revised notes')
  await more.click()
  await menu.getByText('Delete permanently').click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete permanently' }).click()
  await expect(page.locator('.cmp--home')).toBeVisible()
  await expect(page.locator('.sd-list').getByText('Revised notes')).toHaveCount(0)
})

test('native approval and question [perf:P15]', async ({ page, app }) => {
  await page.locator('.sd-list').getByText('Decision').click()
  await expect(page.locator('.perm__acts')).toBeVisible()
  await page.locator('.perm__acts').getByText('Allow once').click()
  await expect(page.locator('.perm__acts')).toHaveCount(0)
  await page.locator('.q53__opt').first().click()
  await expect(page.locator('.q53__opt')).toHaveCount(0)
  await expectTimings(app, ['P15', 'P15.codex'])
})

test('denial and keyboard response [perf:P15]', async ({ app, page }) => {
  await page.locator('.sd-list').getByText('Decision').click()
  await page.locator('.perm__acts').getByText('Deny').click()
  await expect(page.locator('.perm__acts')).toHaveCount(0)
  await expect(page.locator('.q53__opt').nth(1)).toBeEnabled()
  await page.locator('.q53').press('2')
  await expect(page.locator('.q53')).toHaveCount(0)
  const decisions = await app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(r => r.interactionId))
  expect(decisions).toMatchObject([
    { op: 'interactions.resolve', decision: 'deny', interactionId: 'approve' },
    { op: 'interactions.answer', answers: [{ selected: ['books'], questionId: 'topic' }] },
  ])
})

test('streaming text, stop and queue controls [perf:P08] [perf:P14] [perf:P19]', async ({ page }) => {
  await page.locator('.cmp--home .cmp__field').fill('New question')
  await page.locator('.cmp--home .cmp-go').click()
  await expect(page.locator('.turn.is-live .q')).toContainText('New question')
  await expect(page.locator('.turn.is-live .th__sum')).toBeVisible()
  await expect(page.locator('.tx-caret')).toBeVisible()
  await expect(page.locator('.turn.is-live .kb-md')).toContainText('Streaming')
  const field = page.locator('.ch-dock .cmp__field')
  await field.fill('Follow up')
  await field.press('Enter')
  await expect(page.locator('.qu__peek')).toHaveText('Follow up')
  await page.locator('.qu__head').click()
  await page.locator('.qu__row').getByLabel('Remove').click()
  await expect(page.locator('.qu')).toHaveCount(0)
  await field.fill('Another question')
  await page.locator('.ch-dock .cmp-go').click()
  const queue = page.locator('.qu__head')
  await expect(queue).toContainText('Another question')
  if (await queue.getAttribute('aria-expanded') === 'false') {await queue.click()}
  await page.locator('.qu__row').getByLabel('Send now').click()
  await expect(page.locator('.qu')).toHaveCount(0)
  const stop = page.locator('.ch-dock').getByLabel('Stop', { exact: true })
  if (await stop.isVisible()) {await stop.click()}
  await expect(page.locator('.tx-caret')).toHaveCount(0)
})

test('legacy history is read-only and the local CSV uses a real file route', async ({ page }) => {
  await page.locator('.sd-list').getByText('Earlier discussion').click()
  await expect(page.locator('.ch-dock')).toContainText('This chat is read-only')
  await expect(page.locator('.ch-dock .cmp')).toHaveCount(0)
  await expect(page.locator('.th__sum')).toContainText('Worked for 0 s')
  await expect(page.getByLabel('Branch chat')).toHaveCount(0)
  await page.getByText('Preview', { exact: true }).click()
  await expect(page.locator('.rf53-dlg__tab tbody td')).toHaveText(['Value, one', '42'])
  await page.locator('.rf53-dlg').getByLabel('Close').click()
  await expect(page.locator('.rf53-dlg')).toHaveCount(0)
})

test('web permissions are revoked with the local backend and persist across tabs', async ({ page }) => {
  const notes = page.locator('.sd-list').getByText('Reading notes')
  await notes.click()
  await page.getByText('Web allowed').click()
  await page.getByText('Stop allowing').click()
  await expect(page.locator('.wb53')).toHaveCount(0)
  await page.locator('.sd-list').getByText('Long conversation').click()
  await notes.click()
  await expect(page.locator('.ch-head h2')).toHaveText('Reading notes')
  await expect(page.locator('.wb53')).toHaveCount(0)
})

test('export download goes through the native save dialog boundary', async ({ page }) => {
  await page.locator('.sd-list').getByText('Reading notes').click()
  await page.locator('.ch-head').getByLabel('Export').click()
  await page.getByRole('dialog').getByText('Download').click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('stopping an active turn freezes the cursor and exposes the partial result [perf:P12] [perf:P13] [perf:P14] [perf:P33]', async ({ page, app }) => {
  await page.locator('.cmp--home .cmp__field').fill('New question')
  await page.locator('.cmp--home .cmp-go').click()
  await expect(page.locator('.turn.is-live .kb-md')).toContainText('Streaming')
  await page.locator('.ch-dock').getByLabel('Stop', { exact: true }).click()
  await expect(page.locator('.tx-caret')).toHaveCount(0)
  await expect(page.locator('.stopped')).toContainText('partial')
  await expect(page.locator('.msg--asst .kb-md')).toContainText('Streaming')
  await expectTimings(app, ['P08', 'P12', 'P13', 'P14', 'P17', 'P33'])
})

test('coalesces BB bursts and preserves the reading position [perf:P16] [perf:P17] [perf:P19]', async ({ page, app }) => {
  await page.locator('.cmp--home .cmp__field').fill('New question')
  await page.locator('.cmp--home .cmp-go').click()
  const text = page.locator('.tx-live').first()
  await expect(text).toContainText('Streaming ' + 'answer '.repeat(12).trim())
  const pane = page.locator('.ch-scroll')
  const grow = async (count: number, chunks: number) => {
    await app.evaluate((_, args) => globalThis.paperChatHarness.growAnswer(args.count, args.chunks), { count, chunks })
    // These bursts stop just after the space in "More text ". Markdown trims that space.
    const size = count + (chunks - 1) * 10
    await expect.poll(() => text.evaluate(el => el.textContent?.length), { intervals: [16, 50], timeout: 500 })
      .toBe(size - 1)
  }
  await grow(500, 1)
  await text.evaluate(el => {
    let frame = 0
    const frames: Array<number> = []
    const first = el.querySelector('p')?.firstChild
    const observer = new MutationObserver(batch => {
      // One Markdown paint can update several nodes in a single mutation batch.
      if (batch.length) {frames.push(first?.isConnected ? frame : -1)}
    })
    observer.observe(el, { subtree: true, childList: true, characterData: true })
    let request = 0
    const tick = () => { frame++; request = requestAnimationFrame(tick) }
    tick()
    Object.assign(window, { stopObservingText() { observer.disconnect(); cancelAnimationFrame(request); return frames } })
  })
  await grow(510, 50)
  const selection = await text.evaluate(el => {
    const node = el.querySelector('p')!.firstChild!
    const range = window.getSelection()!
    range.setBaseAndExtent(node, 7, node, 45)
    return range.toString()
  })
  expect(selection.length).toBe(38)
  await grow(9510, 50)
  expect(await text.evaluate(() => {
    const range = window.getSelection()!
    const value = range.toString()
    range.removeAllRanges()
    return value
  })).toBe(selection)
  await expect.poll(() => pane.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(3)
  await pane.hover()
  await page.mouse.wheel(0, -500)
  await expect.poll(() => pane.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeGreaterThan(300)
  const before = await pane.evaluate(el => el.scrollTop)
  await grow(10_010, 50)
  const frames = await page.evaluate(() => window.stopObservingText())
  expect(frames).not.toContain(-1)
  expect(frames.length).toBeGreaterThan(0)
  expect(new Set(frames).size).toBe(frames.length)
  expect(Math.abs(before - await pane.evaluate(el => el.scrollTop))).toBeLessThan(3)
  await page.locator('.cmp-latest:visible').first().click()
  await expect.poll(() => pane.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(3)
})

test('ten comparison tables keep the answer in place [perf:P20] [perf:P21] [perf:P22]', async ({ page, app }) => {
  await page.locator('.sd-list').getByText('Comparison tables').click()
  await expect(page.locator('.turn .b54')).toHaveCount(10)
  const drawing = page.locator('figure.b54-gh[aria-busy=true]')
  await expect(drawing).toBeInViewport()
  await expect(drawing.locator('i')).toHaveCount(3)
  expect(await drawing.evaluate(node => node.getAnimations({ subtree: true }).length)).toBe(0)
  await page.evaluate(() => {
    let shift = 0
    const observer = new PerformanceObserver(records => {
      for (const item of records.getEntries()) {if ('value' in item && typeof item.value === 'number') {shift += item.value}}
    })
    observer.observe({ type: 'layout-shift' })
    const frames: Array<string> = []
    let id = 0
    function sample() {
      const last = document.querySelector('.turn .b54:last-of-type')
      const frame = last?.matches('.b54-gh') && last.querySelectorAll('i').length === 3
        ? 'drawing' : last?.querySelectorAll('td').length === 2 && last.querySelector('.b54-acts') ? 'ready' : 'partial'
      if (frame !== frames.at(-1)) {frames.push(frame)}
      id = requestAnimationFrame(sample)
    }
    sample()
    Object.assign(window, { stopWatchingBlocks() {
      cancelAnimationFrame(id)
      observer.disconnect()
      return { shift, frames }
    } })
  })
  const end = page.getByText('End of comparison')
  const top = await end.evaluate(el => el.getBoundingClientRect().top)
  await app.evaluate(() => globalThis.paperChatHarness.resolveComparison())
  await expect(page.locator('.turn .b54 table')).toHaveCount(10)
  await page.evaluate(() => new Promise(resolve => { requestAnimationFrame(() => requestAnimationFrame(resolve)) }))
  const { shift, frames } = await page.evaluate(() => window.stopWatchingBlocks())
  expect(frames).toEqual(['drawing', 'ready'])
  await test.info().attach('P21', { body: JSON.stringify({ shift, frames }), contentType: 'application/json' })
  expect(shift).toBeLessThanOrEqual(0.05)
  expect(Math.abs(await end.evaluate(el => el.getBoundingClientRect().top) - top)).toBeLessThan(3)
})


test('native typed response and product-scoped decisions use independent requests', async ({ app, page }) => {
  await page.locator('.sd-list').getByText('Decision').click()
  await page.locator('.perm__acts').getByText('Deny').click()
  const custom = page.getByLabel('Other answer')
  await custom.fill('Together')
  await custom.press('Enter')
  await expect(page.locator('.turn.is-last')).toContainText('Thank you')
  await page.locator('.sd-list').getByText('Permissions', { exact: true }).click()
  await expect(page.locator('.ap53__diff del')).toHaveText('First reading')
  await expect(page.locator('.ap53__diff ins')).toHaveText('Second reading')
  await page.getByRole('group', { name: 'Search the web?' }).getByText('Allow in this chat').click()
  await page.getByRole('group', { name: 'Correct the summary?' }).getByText('Allow once').click()
  await page.getByText('Links', { exact: true }).click()
  await expect(page.locator('.x-note__list a')).toHaveText('Reading group')
  const decisions = await app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(r => r.interactionId))
  expect(decisions).toMatchObject([
    { op: 'interactions.resolve', decision: 'deny', interactionId: 'approve' },
    { op: 'interactions.answer', answers: [{ selected: [], questionId: 'topic', freeText: 'Together' }] },
    { op: 'product.decide', decision: 'allow_chat', interactionId: 'web' },
    { op: 'product.decide', decision: 'allow', interactionId: 'fix' },
  ])
})
