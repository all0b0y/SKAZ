import { test as desktop, expect } from './fixture'
import { makeProfile, release, seedProfile } from './desktop'
import { installChatBridge } from './chatBridge'

// Wait for real session startup before replacing chat IPC. That independent
// transition correctly refreshes all chats once and is not a step event.
const test = desktop.extend({
  dir: async ({baseURL: _baseURL}, provide) => {
    const dir = await makeProfile()
    try { await seedProfile(dir, 'chat'); await provide(dir) }
    finally { await release(dir) }
  },
})

declare global {
  interface Window {
    readStepCounts(): { labels: Array<string>; fieldCommits: number; composerMutations: number }
  }
}

test('steps refresh only the active timeline, without committing the composer [perf:P18] [perf:C05]', async ({ page, app }) => {
  await expect.poll(() => page.evaluate(async () => (await window.skaz.bbStatus?.())?.phase),
    {timeout: 30_000}).toBe('ready')
  await installChatBridge(app, page)
  await page.reload()
  await app.evaluate(() => { globalThis.paperChatHarness.paperStream.manual = true })
  await page.locator('.cmp--home[data-context-ready=true] .cmp__field').fill('New question')
  await page.locator('.cmp--home .cmp-go').click()
  await expect(page.locator('.ch-dock .cmp[data-context-ready=true]')).toBeVisible()
  await expect.poll(() => app.evaluate(() => !!globalThis.paperChatHarness.step)).toBe(true)
  const label = page.locator('.turn.is-live .th__sum .th__label')
  const stop = page.locator('.ch-dock .cmp-go')
  await expect(stop).toHaveAccessibleName(/Stop/)
  await app.evaluate(() => {
    const probe = globalThis.paperChatHarness
    probe.holdNextSnapshot = true
    probe.step?.('Outdated step', {idle:true})
  })
  await expect.poll(() => app.evaluate(() => !!globalThis.paperChatHarness.releaseSnapshot)).toBe(true)
  await app.evaluate(() => globalThis.paperChatHarness.step?.('Reading 0'))
  await expect(label).toHaveText('Reading 0')
  await app.evaluate(() => globalThis.paperChatHarness.releaseSnapshot?.())
  await page.evaluate(() => new Promise<void>(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  }))
  await expect(label).toHaveText('Reading 0')
  await expect(stop).toHaveAccessibleName(/Stop/)
  await page.evaluate(() => {
    const composer = document.querySelector('.ch-dock .cmp')
    const label = document.querySelector('.turn.is-live .th__sum .th__label')
    if (!composer || !label) {throw new Error('No active work row')}
    const counts = { labels: new Array<string>(), fieldCommits: 0, composerMutations: 0 }
    Object.assign(globalThis, { paperRenderCount: () => { counts.fieldCommits++ } })
    const field = new MutationObserver(entries => { counts.composerMutations += entries.length })
    field.observe(composer, {subtree:true, childList:true, attributes:true, characterData:true})
    const title = new MutationObserver(() => counts.labels.push(label.textContent ?? ''))
    title.observe(label, {subtree:true, childList:true, characterData:true})
    window.readStepCounts = () => {
      field.disconnect()
      title.disconnect()
      return counts
    }
  })
  const calls = await app.evaluate(async () => {
    const probe = globalThis.paperChatHarness
    const start = performance.now()
    const offset = probe.paperBB.length
    probe.step?.('Reading 0', { unchanged: true })
    for (let index = 1; index <= 30; index++) {
      const due = start + (index - 0.5) * 20_000 / 30
      await new Promise(resolve => { setTimeout(resolve, Math.max(0, due - performance.now())) })
      probe.step?.('Reading ' + index)
    }
    await new Promise(resolve => { setTimeout(resolve, Math.max(0, start + 20_000 - performance.now())) })
    return probe.paperBB.slice(offset).filter(call => call.chatId === 'new-question').map(call => call.op)
  })
  const reads = calls.filter(op => op === 'snapshot').length
  expect(reads).toBeGreaterThan(0)
  expect(reads).toBeLessThanOrEqual(40)
  expect(calls).not.toContain('interactions.list')
  expect(calls).not.toContain('product.list')
  await expect(label).toHaveText('Reading 30')
  const counts = await page.evaluate(() => window.readStepCounts())
  expect(counts.fieldCommits).toBe(0)
  expect(counts.composerMutations).toBe(0)
  expect(counts.labels.at(-1)).toBe('Reading 30')
  expect(counts.labels.every((value, index) => /^Reading \d+$/.test(value) && value !== counts.labels[index - 1])).toBe(true)

  await app.evaluate(() => {
    const probe = globalThis.paperChatHarness
    probe.paperBB.length = 0
    probe.interactionsChanged?.()
  })
  await expect.poll(() => app.evaluate(() => globalThis.paperChatHarness.paperBB
    .find(entry => entry.op === 'interactions.list')?.afterSeq)).toBe(42)
  const decisions = await app.evaluate(() => globalThis.paperChatHarness.paperBB.map(entry => entry.op))
  expect(decisions).not.toContain('product.list')
  expect(decisions).not.toContain('snapshot')

  await app.evaluate(() => {
    const probe = globalThis.paperChatHarness
    probe.paperBB.length = 0
    probe.interactionsChanged?.('product')
  })
  await expect.poll(() => app.evaluate(() => globalThis.paperChatHarness.paperBB
    .filter(entry => entry.chatId === 'new-question').map(entry => entry.op))).toEqual(['product.list'])
})
