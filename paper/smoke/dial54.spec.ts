import { chatTest as test, expect } from './fixture'

declare global {
  interface Window {
    dialSample(): { actions: Array<string | null>; connected: boolean; changes: Array<{ at: number; label: string }> }
  }
}

test('C1, C2 and C4 share a one-second clock without blinking or repainting idle work', async ({ page }) => {
  const waiting = page.locator('.sd-row[data-chat-id="decision"]')
  await expect(waiting.locator('.w54-wait i')).toBeVisible()
  await expect(waiting.locator('.n')).toHaveText('Needs you')
  await waiting.click()
  const row = page.locator('.turn.is-last .th__sum')
  await expect(row.locator('.w54-wait')).toBeVisible()
  await expect(row.locator('.th__label')).toHaveText('Waiting for your answer')
  await expect(row.locator('.th__time')).toHaveCount(0)
  await page.locator('.perm__acts').getByText('Deny').click()
  await expect(page.locator('.perm__acts')).toHaveCount(0)
  await expect(page.locator('.q53__opt').nth(1)).toBeEnabled()
  await page.locator('.q53').press('2')
  await expect(page.locator('.turn.is-last')).toContainText('Thank you')
  await expect(row.locator('.w54-wait')).toHaveCount(0)
  await expect(waiting.locator('.w54-wait')).toHaveCount(0)
  await page.locator('.sd-head').getByLabel('New chat').click()
  await page.locator('.cmp--home .cmp__field').fill('New question')
  await page.locator('.cmp--home .cmp-go').click()
  await expect(page.locator('.tx-live')).toContainText('Streaming ' + 'answer '.repeat(12).trim())
  await expect(row.locator('.w54-dial i')).toBeVisible()
  await expect(row.locator('.th__time')).toHaveText(/^\d+:\d\d$/)
  await expect(row).toBeEnabled()
  await expect(page.locator('.sd-row[aria-current=true] .w54-dial.sm')).toBeVisible()
  await expect(page.locator('.tx-caret')).toBeVisible()
  await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0)
  const sample = await row.evaluate(async node => {
    const clock = node.querySelector('.th__time')!
    const hand = node.querySelector('i')!
    const seconds = () => Number(getComputedStyle(hand).getPropertyValue('--s'))
    const start = seconds()
    const before = clock.textContent
    let changes = 0
    let animated = false
    const observer = new MutationObserver(records => {
      changes += records.length
      animated ||= document.getAnimations().length > 0
    })
    observer.observe(node, { attributes: true, childList: true, characterData: true, subtree: true })
    await new Promise(resolve => {setTimeout(resolve, 10_000)})
    observer.disconnect()
    return { changes, ticks: (seconds() - start + 60) % 60, changed: clock.textContent !== before,
      connected: node.isConnected, animated: animated || document.getAnimations().length > 0 }
  })
  expect(sample).toMatchObject({ connected: true, changed: true, animated: false })
  expect(sample.changes).toBeGreaterThanOrEqual(9)
  expect(sample.changes).toBeLessThanOrEqual(12)
  expect(sample.ticks).toBeGreaterThanOrEqual(9)
  expect(sample.ticks).toBeLessThanOrEqual(11)
  const paused = await row.evaluate(async node => {
    const root = document.documentElement
    const time = node.querySelector('.th__time')!
    const before = [time.textContent, root.style.getPropertyValue('--s')]
    const hidden = root.dataset.hidden
    root.dataset.hidden = 'true'
    document.dispatchEvent(new Event('paper-visibility'))
    try {
      await new Promise(resolve => {setTimeout(resolve, 1300)})
      return { before, after: [time.textContent, root.style.getPropertyValue('--s')] }
    } finally {
      if (hidden === undefined) {delete root.dataset.hidden} else {root.dataset.hidden = hidden}
      document.dispatchEvent(new Event('paper-visibility'))
    }
  })
  expect(paused.after).toEqual(paused.before)
  await expect(row.locator('.th__time')).not.toHaveText(paused.before[0] ?? '')
  await page.locator('.ch-dock').getByLabel('Stop', { exact: true }).click()
  await expect(row).toContainText('Stopped')
  await expect(page.locator('.tx-caret')).toHaveCount(0)
})

test('C1 retains the last step for at least 1.2 seconds and a transient idle snapshot never replaces Stop', async ({ app, page }) => {
  await app.evaluate(() => {globalThis.paperChatHarness.paperStream.manual = true})
  await page.locator('.cmp--home .cmp__field').fill('New question')
  await page.locator('.cmp--home .cmp-go').click()
  const summary = page.locator('.turn.is-last .th__sum')
  const label = summary.locator('.th__label')
  const action = page.locator('.ch-dock .cmp-go')
  await expect(action).toHaveAccessibleName('Stop')
  await expect(label).toHaveText('Starting Codex')
  await expect(summary).toBeEnabled()
  await expect.poll(() => app.evaluate(() => !!globalThis.paperChatHarness.step)).toBe(true)
  await label.evaluate(node => {
    const control = document.querySelector('.ch-dock .cmp-go')!
    const changes: Array<{ label: string; at: number }> = []
    const actions: Array<string | null> = []
    const observer = new MutationObserver(records => {
      for (const record of records) {
        if (record.type === 'attributes') {actions.push(record.oldValue)}
        else {changes.push({ label: node.textContent ?? '', at: performance.now() })}
      }
    })
    observer.observe(node, { characterData: true, childList: true, subtree: true })
    observer.observe(control, { attributeFilter: ['aria-label'], attributeOldValue: true })
    Object.assign(window, { dialSample: () => {
      observer.disconnect()
      return { changes, actions, connected: control.isConnected && node.isConnected }
    } })
  })
  await app.evaluate(() => globalThis.paperChatHarness.step?.('Reading notes'))
  await expect(label).toHaveText('Reading notes')
  await app.evaluate(() => globalThis.paperChatHarness.finishStep?.())
  await expect(summary).toBeEnabled()
  await app.evaluate(() => globalThis.paperChatHarness.step?.('Comparing', { idle: true }))
  await expect(action).toHaveAccessibleName('Stop')
  await app.evaluate(() => globalThis.paperChatHarness.step?.('Checking sources'))
  await expect(label).toHaveText('Checking sources')
  await app.evaluate(() => globalThis.paperChatHarness.finishStep?.())
  await summary.click()
  await expect(page.locator('.call[data-state=ok]')).toHaveCount(3)
  await expect(label).toHaveText('Checking sources')
  await expect(action).toHaveAccessibleName('Stop')
  const sample = await page.evaluate(() => window.dialSample())
  expect(sample.connected).toBe(true)
  expect(sample.actions).toEqual([])
  expect(sample.changes.map(item => item.label)).toEqual(['Reading notes', 'Checking sources'])
  expect(sample.changes[1]!.at - sample.changes[0]!.at).toBeGreaterThanOrEqual(1199)
  await action.click()
  await expect(summary).toContainText('Stopped')
  await expect(action).not.toHaveAccessibleName('Stop')
})
