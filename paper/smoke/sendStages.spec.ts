import { CHANNELS } from '../../electron/channels'
import { chatTest, expect } from './fixture'

chatTest('C3 warms the connection, paints the waiting question before dispatch and offers Stop through a slow start', async ({ app, page }) => {
  await app.evaluate(({ipcMain}, warmup) => {
    const harness = globalThis.paperChatHarness
    harness.paperStream.manual = true
    ipcMain.removeHandler(warmup)
    ipcMain.handle(warmup, () => {harness.paperBB.push({op:'warmup'})})
  }, CHANNELS.bbWarmup)
  const field = page.locator('.cmp--home[data-context-ready=true] .cmp__field')
  await field.fill('New question')
  await expect.poll(() => app.evaluate(() => globalThis.paperChatHarness.paperBB.some(row => row.op === 'warmup'))).toBe(true)
  const start = await page.locator('.cmp--home .cmp-go').evaluate(button => {
    return new Promise<{at:number;ms:number}>((resolve, reject) => {
      const begin = performance.now()
      const timeout = setTimeout(() => { observer.disconnect(); reject(new Error('Missing optimistic turn')) }, 3000)
      const observer = new MutationObserver(() => {
        const turn = document.querySelector('.turn.is-live')
        if (turn?.querySelector('.th__label')?.textContent !== 'Waiting to send' ||
            turn.querySelector('.q')?.textContent !== 'New question' || !document.querySelector('.ch-dock')) {return}
        observer.disconnect()
        clearTimeout(timeout)
        requestAnimationFrame(() => resolve({at:Date.now(), ms:performance.now() - begin}))
      })
      observer.observe(document.body, {childList:true, subtree:true, characterData:true})
      if ('click' in button) {button.click()}
    })
  })
  expect(start.ms).toBeLessThanOrEqual(100)
  const label = page.locator('.turn.is-live .th__label')
  await expect(label).toHaveText('Waiting for Codex')
  const inlineStop = page.locator('.turn.is-live .th').getByRole('button', {name: 'Stop', exact: true})
  await expect(inlineStop).toHaveCount(0)
  const sentAt = await app.evaluate(() => globalThis.paperChatHarness.paperStream.sentAt)
  expect(sentAt).toBeGreaterThanOrEqual(start.at)
  const stop = page.locator('.ch-dock .cmp-go[aria-label=Stop]')
  await expect(stop).toBeEnabled()
  await expect(label).toHaveText('Codex hasn’t answered yet', {timeout:13_000})
  await expect(inlineStop).toHaveCount(0)
  await expect(stop).toBeEnabled()
  // A next question takes over the message button, so Stop moves beside the work row.
  const next = page.locator('.ch-dock .cmp__field')
  await next.fill('And another one')
  await expect(stop).toHaveCount(0)
  await expect(inlineStop).toBeEnabled()
  await next.fill('')
  await expect(stop).toBeEnabled()
  await app.evaluate(() => globalThis.paperChatHarness.growAnswer(32, 1))
  await expect(page.locator('.tx-live').first()).toHaveText(/\S/u)
  await expect(label).not.toHaveText('Codex hasn’t answered yet')
  await expect(inlineStop).toHaveCount(0)
  await stop.click()
  await expect(page.locator('.tx-caret')).toHaveCount(0)
  await expect.poll(() => app.evaluate(() =>
    globalThis.paperChatHarness.paperChatMetrics.find(row => row.metric === 'P13')?.ms)).toBeLessThanOrEqual(1000)
})
