import { chatTest as test, expect } from './fixture'
import type { KbPage } from '../src/types'

// The destination and navigation use the local wiki. The BB provider is isolated in chatBridge.
test('save an answer to a chosen wiki page and follow its link', async ({ app, page }) => {
  const id = await page.evaluate(async () => {
    const result = await window.skaz.request<KbPage>({
      method: 'POST', path: '/kb/wiki/paper/note', body: { title: 'Агентные системы', body: 'Session notes' },
    })
    if (!result.ok) {throw new Error(result.detail)}
    return result.data.id
  })
  await page.locator('.sd-list').getByText('Reading notes').click()
  const answer = page.locator('.turn.is-last')
  await answer.getByRole('button', { name: 'Save to wiki' }).click()
  const chooser = page.getByRole('dialog', { name: 'Save to wiki' })
  await expect(chooser).toContainText('Add to a page')
  await chooser.getByRole('button', { name: 'Агентные системы' }).click()
  const notice = answer.locator('.m54-saved')
  await expect(notice).toHaveText('Saved to Агентные системы. Two sentences without a source were left out.')
  const calls = await app.evaluate(() => globalThis.paperChatHarness.paperBB.filter(row => row.op === 'saveAnswer'))
  expect(calls).toEqual([{ op: 'saveAnswer', chatId: 'notes', messageId: 'notes-4', pageId: id }])
  await expect(answer.getByRole('button', { name: 'Save to wiki' })).toHaveCount(0)
  await notice.getByRole('link', { name: 'Агентные системы' }).click()
  await expect(page.locator('.pg-title')).toHaveText('Агентные системы')
})
