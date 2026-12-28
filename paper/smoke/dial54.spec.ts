import { chatTest as test, expect } from './fixture'
import { newChat } from './navigate'

declare global {
  interface Window {
    stopSample(): { actions: Array<string | null>; connected: boolean }
  }
}

const elapsed = /^(<1 s|(\d+ min )?\d+ s)$/

test('C1, C2 and C4 share a one-second clock without blinking or repainting idle work', async ({ page }) => {
  const waiting = page.locator('.sd-row[data-chat-id="decision"]')
  await expect(waiting.locator('.w54-wait i')).toBeVisible()
  await expect(waiting.locator('.n')).toHaveText('Needs you')
  await waiting.click()
  const row = page.locator('.turn.is-last .th__sum')
  await expect(row.locator('.w54-wait')).toBeVisible()
  await expect(row.locator('.th__label')).toHaveText('Waiting for your answer')
  await expect(row.locator('.th__time')).toHaveText(elapsed)
  await page.locator('.perm__acts').getByText('Deny').click()
  await expect(page.locator('.perm__acts')).toHaveCount(0)
  await expect(page.locator('.q53__opt').nth(1)).toBeEnabled()
  await page.locator('.q53').press('2')
  await expect(page.locator('.turn.is-last')).toContainText('Thank you')
  await expect(row.locator('.w54-wait')).toHaveCount(0)
  await expect(waiting.locator('.w54-wait')).toHaveCount(0)
  await newChat(page)
  await page.locator('.cmp--home .cmp__field').fill('New question')
  await page.locator('.cmp--home .cmp-go').click()
  await expect(page.locator('.tx-live')).toContainText('Streaming ' + 'answer '.repeat(12).trim())
  await expect(row.locator('.g-work .animal-loader')).toBeVisible()
  await expect(row.locator('.th__time')).toHaveText(elapsed)
  // The open chat has one animal, in its own work row. The list names the state in words.
  await expect(page.locator('.sd-row[aria-current=true] .n')).toHaveText('Working')
  await expect(page.locator('.animal-loader:visible')).toHaveCount(1)
  await expect(page.locator('.tx-caret')).toBeVisible()
  // The animal is drawn on its own canvas. Nothing else may pulse or blink.
  const blinking = () => page.evaluate(() => document.getAnimations()
    .filter(animation => animation.effect?.getTiming().iterations === Infinity).length)
  expect(await blinking()).toBe(0)
  const sample = await row.evaluate(async node => {
    const clock = node.querySelector('.th__time')!
    const seconds = () => {
      const [last = 0, minutes = 0] = (clock.textContent?.match(/\d+/gu) ?? []).map(Number).reverse()
      return minutes * 60 + last
    }
    const start = seconds()
    let changes = 0
    const observer = new MutationObserver(records => {changes += records.length})
    observer.observe(node, { attributes: true, childList: true, characterData: true, subtree: true })
    await new Promise(resolve => {setTimeout(resolve, 10_000)})
    observer.disconnect()
    return { changes, ticks: seconds() - start, connected: node.isConnected }
  })
  expect(sample.connected).toBe(true)
  expect(sample.changes).toBeGreaterThanOrEqual(9)
  expect(sample.changes).toBeLessThanOrEqual(12)
  expect(sample.ticks).toBeGreaterThanOrEqual(9)
  expect(sample.ticks).toBeLessThanOrEqual(11)
  expect(await blinking()).toBe(0)
  const paused = await row.evaluate(async node => {
    const root = document.documentElement
    const time = node.querySelector('.th__time')!
    const before = time.textContent
    const hidden = root.dataset.hidden
    root.dataset.hidden = 'true'
    document.dispatchEvent(new Event('paper-visibility'))
    try {
      await new Promise(resolve => {setTimeout(resolve, 1300)})
      return { before, after: time.textContent }
    } finally {
      if (hidden === undefined) {delete root.dataset.hidden} else {root.dataset.hidden = hidden}
      document.dispatchEvent(new Event('paper-visibility'))
    }
  })
  expect(paused.after).toBe(paused.before)
  await expect(row.locator('.th__time')).not.toHaveText(paused.before ?? '')
  await page.locator('.ch-dock').getByLabel('Stop', { exact: true }).click()
  await expect(row).toContainText('Stopped')
  await expect(page.locator('.tx-caret')).toHaveCount(0)
})

test('C1 names only the step under way and a transient idle snapshot never replaces Stop', async ({ app, page }) => {
  await app.evaluate(() => {globalThis.paperChatHarness.paperStream.manual = true})
  await page.locator('.cmp--home .cmp__field').fill('New question')
  await page.locator('.cmp--home .cmp-go').click()
  const summary = page.locator('.turn.is-last .th__sum')
  const label = summary.locator('.th__label')
  const action = page.locator('.ch-dock .cmp-go')
  await expect(action).toHaveAccessibleName('Stop')
  await expect(label).toHaveText('Waiting for Codex')
  await expect.poll(() => app.evaluate(() => !!globalThis.paperChatHarness.step)).toBe(true)
  await action.evaluate(control => {
    const actions: Array<string | null> = []
    const observer = new MutationObserver(records => {
      for (const record of records) {actions.push(record.oldValue)}
    })
    observer.observe(control, { attributeFilter: ['aria-label'], attributeOldValue: true })
    Object.assign(window, { stopSample: () => {
      observer.disconnect()
      return { actions, connected: control.isConnected }
    } })
  })
  const step = (name: string, options?: { idle: boolean }) => app.evaluate((_electron, args) =>
    globalThis.paperChatHarness.step?.(args.name, args.options), { name, options })
  const finish = () => app.evaluate(() => globalThis.paperChatHarness.finishStep?.())
  await step('Reading notes')
  await expect(label).toHaveText('Reading notes')
  // A finished step is no longer what the agent is doing (UX-04).
  await finish()
  await expect(label).toHaveText('Working')
  await step('Comparing', { idle: true })
  await expect(action).toHaveAccessibleName('Stop')
  await step('Checking sources')
  await expect(label).toHaveText('Checking sources')
  await finish()
  await expect(label).toHaveText('Working')
  await summary.click()
  await expect(page.locator('.call[data-state=ok]')).toHaveCount(3)
  await expect(action).toHaveAccessibleName('Stop')
  expect(await page.evaluate(() => window.stopSample())).toEqual({ actions: [], connected: true })
  await action.click()
  await expect(summary).toContainText('Stopped')
  await expect(action).not.toHaveAccessibleName('Stop')
})
