import type { ElectronApplication } from 'playwright'
import { CHANNELS } from '../../electron/channels'
import type { BbChatRequest, BbChatResponse, KbCitation, KbMessagePart } from '../src/types'
import { chatTest as test, expect } from './fixture'

type Snapshot = Extract<BbChatResponse, { kind: 'snapshot' }>
const cite = (citation: KbCitation): KbMessagePart => ({ type: 'cite', citation })

// Replace only the snapshot feed in this disposable chat window. Successive
// cursors append to the same turn without navigating or replacing the page.
async function publish(app: ElectronApplication, snapshot: Snapshot) {
  await app.evaluate(({ BrowserWindow, ipcMain }, { payload, channels }) => {
    const snapshot: Snapshot = JSON.parse(payload)
    ipcMain.removeHandler(channels.bbChat)
    ipcMain.handle(channels.bbChat, (_event, request: BbChatRequest) => {
      if (request.op === 'snapshot') { return snapshot }
      if (request.op === 'queue') { return { kind: 'queue', items: [] } }
      return { kind: 'done' }
    })
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send(channels.bbChanged, snapshot.chat.id, undefined, ['steps'])
    }
  }, { payload: JSON.stringify(snapshot), channels: CHANNELS })
}

test('23 PDF citations keep one number while the answer grows across messages', async ({ page, app }) => {
  await page.locator('.sd-list').getByText('Reading notes').click()
  const answer = page.locator('.turn.is-last')
  await expect(answer).toContainText('A comparison')
  const snapshot = await page.evaluate(() => window.skaz.bbChat?.({ op: 'snapshot', chatId: 'notes' }))
  if (snapshot?.kind !== 'snapshot') { throw new Error('Missing test answer') }
  const chat = snapshot.chat
  const message = chat.messages.at(-1)!
  const original = message.parts.find(p => p.type === 'cite')
  if (!original) { throw new Error('Missing test citation') }
  const pdf = { ...original.citation, material_title: 'A study of ' + 'long titles and page numbers '.repeat(12), year: 2026 }
  const pages = [73, 74, 12, 14, 96, 22, 31, 47, 52, 58, 81]
  message.parts = []
  for (let n = 0; n < 23; n++) {
    message.parts.push({ type: 'text', text: 'Observation ' + n + ' ' },
      cite({ ...pdf, page: pages[n % pages.length]!, quote: 'Passage ' + n }))
  }
  chat.cursor++
  await publish(app, snapshot)
  const sum = answer.locator('.s54-sum')
  const list = answer.locator('.s54-l')
  const inline = answer.locator('button.kb-cite[data-material]')
  await expect(sum).toHaveText('1 source')
  await expect(sum).toHaveAttribute('aria-expanded', 'false')
  await expect(list).not.toBeVisible()
  await expect(inline).toHaveCount(23)
  await expect(inline).toHaveText(Array.from({length:23},(_,i)=>'1p. ' + pages[i%pages.length]))
  for (let i=0;i<23;i++) {
    await expect(inline.nth(i)).toHaveAccessibleName('Source 1, p. ' + pages[i%pages.length])
  }
  expect(await inline.evaluateAll(nodes => [...new Set(nodes.map(n => n.getAttribute('data-src')))])).toEqual(['1'])
  await expect(inline.first()).toHaveAccessibleName('Source 1, p. 73')
  await sum.click()
  const rows = list.locator('.s54-i')
  await expect(rows).toHaveCount(1)
  await expect(rows.locator('.s54-m span')).toHaveText('2026')
  const locations = rows.first().locator('.s54-m button')
  await expect(locations).toHaveText(['p. 12', 'p. 14', 'p. 22', 'p. 31', 'p. 47', 'p. 52', 'p. 58', 'p. 73', '+3'])
  expect(await rows.locator('.s54-t').evaluate(node => node.scrollWidth > node.clientWidth && getComputedStyle(node).whiteSpace === 'nowrap')).toBe(true)
  await locations.last().click()
  await expect(locations).toHaveCount(11)
  await expect(locations.last()).toHaveText('p. 96')

  const removed = { ...pdf, material_id: 'removed', material_title: 'Earlier notes', available: false,
    deleted_at: '2026-12-12T12:00:00Z' }
  const recording = { ...original.citation, material_id: 'audio', material_title: 'Lecture', start_ms: 760_000,
    created_at: '2026-11-18T12:00:00Z' }
  const second = { ...message, id: 'more', seq: message.seq + 1, state: 'streaming' as const, parts: [
    { type: 'text', text: 'More observations ' }, cite(removed), cite(recording),
  ] as Array<KbMessagePart> }
  chat.messages.push(second)
  chat.state = 'answering'
  chat.cursor++
  await publish(app, snapshot)
  await expect(sum).toHaveText('3 sources')
  await expect(rows).toHaveCount(3)
  await expect(inline.first()).toHaveAccessibleName('Source 1, p. 73')
  await expect(rows.nth(1).locator('.s54-t')).toBeDisabled()
  await expect(rows.nth(1).locator('.s54-t')).toHaveCSS('text-decoration-line', 'line-through')
  await expect(rows.nth(1)).toContainText('Removed from your library on 12 Dec')
  await expect(rows.nth(2).locator('.s54-m span')).toHaveText('Recording · 18 Nov')
  await expect(rows.nth(2).locator('.s54-m button')).toHaveText('12:40')
  second.parts.push(cite({ ...recording, quote: 'Same moment' }), cite({ ...pdf, page: 73 }),
    cite({ ...original.citation, material_id: 'web', material_title: 'A web page', site: 'example.org' }),
    { type: 'knowledge' }, { type: 'page', page: { id: 'wiki', kind: 'note', title: 'Reading list' }, block_id: null })
  chat.messages.at(-1)!.state = 'done'
  chat.state = 'idle'
  chat.cursor++
  await publish(app, snapshot)
  await expect(sum).toHaveText('4 sources')
  await expect(rows.locator('b')).toHaveText(['1', '2', '3', '4'])
  await expect(rows.last().locator('.s54-m span')).toHaveText('Web page · example.org')
  await expect(answer.locator('.kb-cite.is-gone')).toHaveText('2')
  await expect(answer.getByRole('button', { name: 'Source 3, 12:40' })).toHaveCount(1)
  await expect(answer.getByRole('button', { name: 'Source 1, p. 73' })).toHaveCount(4)
  await expect(inline.last()).toHaveText('4')
  await expect(answer.locator('.kb-cite.is-own')).toHaveText('General knowledge')
  await expect(answer.getByRole('button', { name: 'Reading list' }).locator('svg')).toBeVisible()

  second.parts.push({
    type: 'answer_block', id: 'comparison', state: 'ready', hidden: 0, raw: null, beside: false, link: null, error: null, markdown: null,
    sources: [{ type: 'cite', citation: { ...pdf, page: 14 } }, { type: 'cite', citation: { ...pdf, page: 14 } }],
    block: { kind: 'compare', title: 'Summary', columns: ['Left', 'Right'], rows: [{ id: 'r', label: 'Evidence', cells: [
      { id: 'l', text: 'From the paper', agent: false, src: [0, 1] }, { id: 'r', text: 'An inference', agent: true, src: [] },
    ] }] },
  })
  chat.cursor++
  await publish(app, snapshot)
  await expect(answer.locator('td .kb-cite[data-material]')).toHaveAccessibleName('Source 1, p. 14')
  await expect(answer.locator('td .kb-cite.is-own')).toHaveText('General knowledge')
  await expect(sum).toHaveText('4 sources')
  await rows.first().getByText('p. 73', { exact: true }).click()
  await expect(page.locator('.kb-app')).toHaveAttribute('data-aside', 'open')
})

test('chat width with sources keeps the composer aligned and table words intact', async ({page, app}, info) => {
  await page.locator('.sd-list').getByText('Reading notes').click()
  const answer = page.locator('.turn.is-last')
  await expect(answer).toContainText('A comparison')
  const snapshot = await page.evaluate(() => window.skaz.bbChat?.({ op: 'snapshot', chatId: 'notes' }))
  if (snapshot?.kind !== 'snapshot') {throw new Error('Missing test answer')}
  const message = snapshot.chat.messages.at(-1)!
  const citation = message.parts.find(part => part.type === 'cite')
  if (!citation) {throw new Error('Missing test citation')}
  const text = [
    '## Reading seminar', 'Compare the evidence behind each interpretation.',
    '| Chapter | Background | Question | Hypothesis | Literature | Method | Findings | Discussion | Conclusion |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    '| First | Context | Why | Prediction | Sources | Interviews | Examples | Comparison | Limitations |',
    '', 'See the original passage.',
  ].join('\n')
  message.parts = [{type:'text',text},citation]
  snapshot.chat.cursor++
  await publish(app,snapshot)
  await expect(answer.locator('.paper-table')).toBeVisible()
  await answer.locator('.kb-cite[data-material]').first().click()
  await expect(page.locator('.kb-aside__sheet .s54-txt .is-cited mark')).toBeVisible()
  const rows = []
  for (let width = 960; width <= 1920; width += 20) {
    await page.setViewportSize({width,height:900})
    const row = await answer.evaluate(async node => {
      await document.fonts.ready
      // A resize may cancel a transition halfway and start another. Measure once none is left.
      let moving: Array<Animation>
      do {
        await new Promise(resolve => {requestAnimationFrame(() => requestAnimationFrame(resolve))})
        moving = ['.kb-app','.kb-body','.ch-dock .cmp'].flatMap(selector => document.querySelector(selector)!.getAnimations())
        await Promise.allSettled(moving.map(a => a.finished))
      } while (moving.length)
      const body = node.querySelector('.msg--asst .kb-md')!.getBoundingClientRect()
      const field = document.querySelector('.ch-dock .cmp')!.getBoundingClientRect()
      const table = node.querySelector('.paper-table')!
      const cells = Array.from(table.querySelectorAll('th,td'))
      const broken = cells.filter(cell => {
        const range = document.createRange()
        range.selectNodeContents(cell)
        return range.getClientRects().length > 1 || cell.clientWidth < 60
      }).length
      const overflow = ['.ch','.ch-scroll'].some(selector => {
        const box = document.querySelector(selector)!
        return box.scrollWidth > box.clientWidth
      })
      return {width:window.innerWidth, text:body.width, broken, overflow,
        delta: Math.max(Math.abs(body.left-field.left-20),Math.abs(field.right-body.right-20)),
        local: table.scrollWidth > table.clientWidth && getComputedStyle(table).overflowX === 'auto'}
    })
    rows.push(row)
    if (width === 1440) {await page.screenshot({path:info.outputPath('sources-1440.png')})}
  }
  await info.attach('widths.json',{body:JSON.stringify(rows),contentType:'application/json'})
  expect(rows.map(row => row.width)).toEqual(Array.from({length:49},(_,i) => 960 + 20*i))
  expect.soft(rows.filter(row => row.width >= 1180 && row.text < 600)).toEqual([])
  expect.soft(rows.find(row => row.width === 1440)?.text).toBe(720)
  expect.soft(rows.filter(row => row.delta > 1 || row.broken || row.overflow)).toEqual([])
  expect(rows[0]?.local).toBe(true)
})
