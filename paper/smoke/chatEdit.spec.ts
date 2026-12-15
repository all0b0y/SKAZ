import type { ElectronApplication, Page } from 'playwright'
import type { KbMaterial, KbMaterialAdded, KbMaterialSummary, KbMessageInput } from '../src/types'
import { chatTest as test, expect } from './fixture'

// Only the BB conversation is synthetic. Resolve actual materials, passage IDs
// and the source chat's focus in the isolated local library.
async function openEdit(app: ElectronApplication, page: Page, input: KbMessageInput) {
  await app.evaluate((_, saved) => {
    const add = globalThis.paperChatHarness.addEditQuestion
    if (!add) {throw new Error('Missing edit fixture')}
    add(saved)
  }, input)
  await page.getByRole('searchbox', { name: 'Search chats' }).fill('New question')
  await page.locator('.sd-list [data-chat-id="new-question"]').click()
  const question = page.locator('.turn.is-last .msg--user')
  await question.hover()
  await question.getByLabel('Edit question').click()
  const field = page.getByLabel('Edit message')
  await expect(field).toHaveValue(input.text)
  const form = page.locator('.edit')
  return { field, form, send: form.getByRole('button', { name: 'Send', exact: true }) }
}

function actions(app: ElectronApplication) {
  return app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(r => r.op === 'fork' || r.op === 'send'))
}

async function sources(page: Page): Promise<KbMessageInput> {
  return page.evaluate(async () => {
    const list = await window.skaz.request<Array<KbMaterialSummary>>({ method: 'GET', path: '/kb/materials', query: { limit: 20 } })
    if (!list.ok) {throw new Error(list.detail)}
    const source = list.data.find(m => m.title === 'Seminar notes')
    if (!source) {throw new Error('Missing isolated material')}
    const material = await window.skaz.request<KbMaterial>({ method: 'GET', path: '/kb/materials/' + source.id })
    if (!material.ok) {throw new Error(material.detail)}
    const passage = material.data.fragments[0]
    if (!passage) {throw new Error('Missing passage')}
    const extra = await window.skaz.request<KbMaterialAdded>({ method: 'POST', path: '/kb/materials/text',
      body: { folder_id: source.folder_id, title: 'Field notes', text: 'Notes from another seminar.', to_wiki: false } })
    if (!extra.ok) {throw new Error(extra.detail)}
    const input: KbMessageInput = {
      text: 'Compare @Seminar notes with @Field notes.',
      mentions: [source, extra.data.material].map(row => ({ type: 'material', id: row.id, title: row.title })),
      attachments: [source.id], text_only: true, quotes: [
        { source: 'material', id: source.id, seg: passage.seg, text: passage.text },
        { source: 'chat', id: 'new-question', message_id: 'new-question-2', text: 'A reading list.' },
      ],
    }
    return input
  })
}

test('editing keeps the original files, source quotes and reordered mentions in the replacement chat', async ({ app, page }) => {
  const input = await sources(page)
  const { field, form, send } = await openEdit(app, page, input)
  await expect(form).toContainText('1 file, 2 references, 2 quotes, text only')
  for (const invalid of ['Compare @Field notes.', 'Compare @Seminar notes, @Field notes and @Field notes.']) {
    await field.fill(invalid)
    await send.click()
    await expect(form.getByRole('alert')).toContainText('Keep each original @reference')
    await expect(field).toHaveValue(invalid)
    expect(await actions(app)).toEqual([])
  }
  const text = 'Read @Field notes before @Seminar notes.'
  await field.fill(text)
  await send.click()
  await expect(form).toHaveCount(0)
  await expect(page.locator('.ch-head h2')).toHaveText('New question')
  const calls = await actions(app)
  const target = calls[1]?.chatId
  expect(target).toBeTruthy()
  expect(target).not.toBe('new-question')
  const quotes = input.quotes.map(quote => quote.source === 'chat' ? { ...quote, id: target } : quote)
  expect(calls).toEqual([
    expect.objectContaining({ op: 'fork', chatId: 'new-question', messageId: 'new-question-2' }),
    { op: 'send', requestId: expect.any(String), chatId: target, context: {},
      input: { ...input, text, mentions: [...input.mentions].reverse(), quotes } },
  ])
  await expect(page.locator('.turn.is-last .m50-tok--sent')).toHaveText(['@Field notes', '@Seminar notes'])
  await expect(page.getByRole('tablist', { name: 'Open chats' }).getByRole('tab')).toHaveCount(1)
  await page.locator('.sd-list [data-chat-id=new-question]').click()
  await expect(page.locator('.arch')).toContainText('This chat is archived')
  await expect(page.locator('.turn.is-last .q')).toHaveText(input.text)
})

test('an edit cannot transfer an answer from another chat even if the quoted text matches', async ({ app, page }) => {
  const { field, form, send } = await openEdit(app, page, { text: 'Compare', mentions: [], attachments: [],
    quotes: [{ source: 'chat', id: 'notes', message_id: 'notes-2', text: 'A reading list.' }] })
  await field.fill('Compare the answers')
  await send.click()
  await expect(form.getByRole('alert')).toContainText('original chat')
  await expect(field).toHaveValue('Compare the answers')
  expect(await actions(app)).toEqual([])
})

test('an unavailable attachment keeps the draft and creates no copy', async ({ app, page }) => {
  const { field, form, send } = await openEdit(app, page, { text: 'Review', mentions: [], attachments: ['gone'], quotes: [] })
  await field.fill('Review the attachment')
  await send.click()
  await expect(form.getByRole('alert')).toBeVisible()
  await expect(field).toHaveValue('Review the attachment')
  expect(await actions(app)).toEqual([])
})

test('a stale quote cannot be silently omitted from an edited question', async ({ app, page }) => {
  const input = await sources(page)
  input.quotes = input.quotes.map(quote => quote.source === 'material' ? { ...quote, text: 'Not in this passage.' } : quote)
  const { field, form, send } = await openEdit(app, page, input)
  await send.click()
  await expect(form.getByRole('alert')).toContainText('Check the original passage')
  await expect(field).toHaveValue(input.text)
  expect(await actions(app)).toEqual([])
})

test('a chat with no library access cannot resend saved material references', async ({ app, page }) => {
  const input = await sources(page)
  await page.evaluate(async () => {
    const reply = await window.skaz.request({ method: 'PUT', path: '/kb/chats/new-question/search-rules', body: { mode: 'agent' } })
    if (!reply.ok) {throw new Error(reply.detail)}
  })
  const { field, form, send } = await openEdit(app, page, input)
  await send.click()
  await expect(form.getByRole('alert')).toContainText('Check its focus')
  await expect(field).toHaveValue(input.text)
  expect(await actions(app)).toEqual([])
})

test('the text-only BB projection warns before sending and cannot infer a link from typed text', async ({ app, page }) => {
  const { field, form, send } = await openEdit(app, page, { text: 'Question', mentions: [], attachments: [], quotes: [] })
  await expect(form).toContainText('Only the edited text')
  const text = 'Read @Seminar notes'
  await field.fill(text)
  await send.click()
  await expect(page.locator('.turn.is-last .q')).toHaveText(text)
  await expect(page.locator('.ch-head h2')).toHaveText('New question')
  expect((await actions(app))[1]).toMatchObject({ op: 'send', input: { text, mentions: [], attachments: [], quotes: [] } })
})

test('unconfirmed delivery never archives the original or discards the edited question', async ({ app, page }) => {
  await app.evaluate(() => { globalThis.paperChatHarness.editFailure = 'unconfirmed' })
  const { field, form, send } = await openEdit(app, page, { text: 'Question', mentions: [], attachments: [], quotes: [] })
  await field.fill('Edited question')
  await send.click()
  await expect(form.getByRole('alert')).toContainText('Delivery is unconfirmed')
  await expect(form).not.toContainText(/branch/iu)
  await expect(field).toHaveValue('Edited question')
  await expect(send).toBeDisabled()
  await expect(page.locator('.turn.is-last .q')).toHaveText('Question')
  expect(await app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(r => r.op === 'archive'))).toEqual([])
})

test('a failed archive keeps both chats and never offers to resend the confirmed edit', async ({ app, page }) => {
  await app.evaluate(() => { globalThis.paperChatHarness.editFailure = 'archive' })
  const { field, form, send } = await openEdit(app, page, { text: 'Question', mentions: [], attachments: [], quotes: [] })
  await field.fill('Edited question')
  await send.click()
  await expect(page.locator('.toast')).toContainText('original chat')
  await expect(form).toHaveCount(0)
  await expect(page.locator('.turn.is-last .q')).toHaveText('Edited question')
  await page.locator('.sd-list [data-chat-id=new-question]').click()
  await expect(page.locator('.turn.is-last .q')).toHaveText('Question')
  await expect(page.locator('.arch')).toHaveCount(0)
  expect((await actions(app)).filter(r => r.op === 'send')).toHaveLength(1)
})

test('a background edit replaces its tab in place without navigating away from another chat', async ({ app, page }) => {
  await page.locator('.sd-list [data-chat-id=notes]').click()
  await expect(page.locator('.ch-head h2')).toHaveText('Reading notes')
  await app.evaluate(() => { globalThis.paperChatHarness.holdEdit = true })
  const { field, send } = await openEdit(app, page, { text: 'Question', mentions: [], attachments: [], quotes: [] })
  await field.fill('Edited question')
  await send.click()
  await expect.poll(() => app.evaluate(() => !!globalThis.paperChatHarness.releaseEdit)).toBe(true)
  const tabs = page.getByRole('tablist', { name: 'Open chats' }).getByRole('tab')
  await page.getByRole('searchbox', { name: 'Search chats' }).fill('Planning')
  await page.locator('.sd-list [data-chat-id=plan]').click()
  await expect(page.locator('.ch-head h2')).toHaveText('Planning')
  await app.evaluate(() => globalThis.paperChatHarness.releaseEdit?.())
  const target = (await actions(app))[1]?.chatId
  await expect.poll(() => page.evaluate(() => localStorage.getItem('paper.openChatIds'))).toBe(JSON.stringify(['notes', target, 'plan']))
  await expect(tabs).toHaveText(['Reading notes', 'New question', 'Planning'])
  await expect(tabs.last()).toHaveAttribute('aria-selected', 'true')
  await tabs.nth(1).click()
  await expect(page.locator('.turn.is-last .q')).toHaveText('Edited question')
})
