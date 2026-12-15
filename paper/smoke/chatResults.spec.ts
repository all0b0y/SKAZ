import { chatTest as test, expect } from './fixture'
import { closedQuestions } from './chatHistory'

test('stored questions stay attached to their own turn, offer an explicit follow-up, and respect Archive', async ({ app, page }) => {
  await closedQuestions(app)
  await page.locator('.sd-list').getByText('Reading notes').click()
  const first = page.locator('.turn').first()
  await expect(first.locator('.q53-done__a')).toHaveText('You chose Cards')
  await expect(first.locator('.q53-done[data-state=stopped]')).toContainText('Cancelled')
  const pick = page.getByRole('button', { name: 'Pick an option' })
  await expect(pick).toHaveCount(1)
  await pick.click()
  const card = page.locator('.q53')
  await expect(card).toBeFocused()
  await expect.poll(() => card.evaluate(node => {
    const header = node.closest('.ch')?.querySelector('.ch-head')
    return !!header && node.getBoundingClientRect().top >= header.getBoundingClientRect().bottom
  })).toBe(true)
  await expect(card.locator('.q53__opt').first()).toContainText('Books')
  await expect(card.locator('.q53__rec')).toHaveText('recommended')
  await card.press('Escape')
  await expect(pick).toBeFocused()
  await page.locator('.ch-head').getByLabel('More').click()
  await page.getByRole('menu', { name: 'Chat actions' }).getByText('Archive chat').click()
  await expect(page.locator('.arch')).toBeVisible()
  await expect(page.getByText('You wrote your own message')).toBeVisible()
  await expect(pick).toHaveCount(0)
  await page.locator('.arch').getByText('Restore', { exact: true }).click()
  await expect(pick).toBeVisible()
  expect(await app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(i => i.op === 'send'))).toEqual([])
})

for (const path of ['number', 'click', 'write'] as const) {
  test('late answer via ' + path + ' sends one message and keeps the existing draft', async ({ app, page }) => {
    await closedQuestions(app)
    await page.locator('.sd-list').getByText('Reading notes').click()
    const field = page.locator('.ch-dock .cmp__field')
    await field.fill('Keep this draft')
    await page.getByRole('button', { name: 'Pick an option' }).click()
    const card = page.locator('.q53')
    const answer = path === 'number' ? 'Books' : path === 'click' ? 'Plants' : 'Another 2 options'
    if (path === 'number') {await card.press('1')}
    if (path === 'click') {await card.getByRole('button', { name: /Plants/ }).click()}
    if (path === 'write') {
      const other = card.getByLabel('Other answer')
      await other.press('Enter')
      await expect(card).toBeVisible()
      await other.pressSequentially(answer)
      await other.press('Enter')
    }
    const text = 'Answer to the question: ' + answer
    await expect(page.locator('.turn.is-last .msg--user p')).toHaveText(text)
    await expect(page.locator('.turn.is-last .msg--asst')).toContainText('A reply to ' + text)
    await expect(page.locator('.q53__pick')).toHaveCount(0)
    await expect(field).toHaveValue('Keep this draft')
    const calls = await app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(i => ['send', 'interactions.answer', 'interactions.resolve'].includes(i.op ?? '')))
    expect(calls).toMatchObject([{ op: 'send', chatId: 'notes', input: { text, mentions: [], attachments: [], quotes: [] } }])
  })
}
