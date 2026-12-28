import { chatTest as test, expect } from './fixture'
import { blockExamples, showBlocks } from './showBlocks'

test('E16 keeps broken data as text and prepares a correction without sending', async ({ app, page }) => {
  const raw = '<em>two cells</em>'
  const error = 'This comparison didn’t come out: one row has three cells instead of two.'
  await showBlocks(app, page, [{ ...blockExamples.compare, state: 'broken', block: null, markdown: null, error, raw }])
  const panel = page.locator('.b54-br')
  await expect(panel).toContainText(error)
  const more = panel.getByRole('button', { name: 'Show data' })
  await expect(more).toHaveAttribute('aria-expanded', 'false')
  await more.click()
  await expect(panel.locator('pre')).toHaveText(raw)
  await expect(panel.locator('em')).toHaveCount(0)
  await more.click()
  await expect(panel.locator('pre')).toHaveCount(0)
  const draft = page.locator('textarea.cmp__field')
  await draft.fill('My draft')
  await panel.getByRole('button', { name: 'Ask to fix' }).click()
  await expect(draft).toBeFocused()
  expect(await draft.inputValue()).toMatch(/^My draft\n.*comparison didn’t come out/u)
  expect(await app.evaluate(() => globalThis.paperChatHarness.paperBB.some(row => row.op === 'send'))).toBe(false)
})
