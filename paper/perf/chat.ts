import type { CDPSession, ElectronApplication, Locator, Page } from 'playwright'
import { monitor } from './resources'

type Sample = (metric: string, value: number) => void
type Options = { rate: number; long: boolean; resources: boolean; ci: boolean }
type RenderProbe = typeof globalThis & {
  paperRenderCount?: () => void
  paperCommits?: number
  stopCosts?: () => { tasks: number; shifts: number }
  stopFrames?: () => { writes: number; peak: number; replacements: number }
}

async function paints(page: Page) {
  await page.evaluate(() => new Promise<void>(resolve => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())) }))
}

// The start and first observable frame share the same renderer clock. This
// excludes the transport to the Playwright driver and locator retry latency.
async function clickUntil(control: Locator, selector: string, count = 1) {
  return control.evaluate((button, args) => new Promise<number>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Missing chat content after navigation')), 12_000)
    const begin = performance.now()
    const frame = () => {
      if (document.querySelectorAll(args.selector).length < args.count) { requestAnimationFrame(frame); return }
      clearTimeout(timeout)
      resolve(performance.now() - begin)
    }
    if (!('click' in button)) {throw Error('Expected chat button')}
    button.click()
    requestAnimationFrame(frame)
  }), { selector, count })
}

async function costs(page: Page) {
  await page.evaluate(() => {
    let shifts = 0, tasks = 0
    const consume = (entries: Array<PerformanceEntry>) => {
      for (const entry of entries) {
        if (entry.entryType === 'longtask') {tasks++}
        if (entry.entryType === 'layout-shift' && 'value' in entry && typeof entry.value === 'number') {shifts += entry.value}
      }
    }
    const observer = new PerformanceObserver(records => consume(records.getEntries()))
    observer.observe({ entryTypes: ['longtask', 'layout-shift'] })
    ;(globalThis as RenderProbe).stopCosts = () => {
      consume(observer.takeRecords())
      observer.disconnect()
      return { tasks, shifts }
    }
  })
  return async () => page.evaluate(() => {
    const finish = (globalThis as RenderProbe).stopCosts
    if (!finish) { throw new Error('Missing chat probe.') }
    return finish()
  })
}

async function history(app: ElectronApplication, page: Page, sample: Sample) {
  const item = (id: string) => page.locator('.sd-list [data-chat-id="' + id + '"]')
  await item('long').waitFor()
  const start = await app.evaluate(() => globalThis.paperChatHarness.paperBB.length)
  sample('P05', await clickUntil(item('long'), '.ch-scroll .turn.is-last .q'))
  await paints(page)
  const calls = await app.evaluate((_, offset) => {
    const rows = globalThis.paperChatHarness.paperBB.slice(offset).filter(row => row.chatId === 'long')
    return { all: rows.length, snapshots: rows.filter(row => row.op === 'snapshot').length }
  }, start)
  sample('P05.bb_requests', calls.all)
  sample('P05.snapshots', calls.snapshots)
  if (calls.snapshots !== 1) {throw new Error('Opening a chat must only read one history page.')}

  await item('tables').click()
  const comparison = '.turn figure[data-block=compare] table'
  await page.locator('.turn figure.b54[aria-busy=true]').waitFor()
  await page.waitForFunction(selector => document.querySelectorAll(selector).length === 9, comparison)
  await paints(page)
  const observe = await costs(page)
  const resolving = await app.evaluate(() => {
    const now = Date.now()
    ;globalThis.paperChatHarness.resolveComparison()
    return now
  })
  const rendered = await page.evaluate(selector => new Promise<number>((resolve, reject) => {
    const start = performance.now()
    const frame = () => {
      if (document.querySelectorAll(selector).length === 10) {resolve(Date.now())}
      else if (performance.now() - start > 10_000) {reject(new Error('Comparison did not appear'))}
      else {requestAnimationFrame(frame)}
    }
    frame()
  }), comparison)
  sample('P20', rendered - resolving)
  await paints(page)
  sample('P21', (await observe()).shifts)
  await item('long').click()
  await page.locator('.turn.is-last .q').filter({ hasText: 'Question 150' }).waitFor()
  sample('P22', await clickUntil(item('tables'), comparison, 10))

  const formulas = await costs(page)
  await item('math').click()
  await page.waitForFunction(() => document.querySelectorAll('.turn .paper-math').length === 50)
  // Visit unrendered entries, in reading order. Offscreen formulas are lazy.
  for (let i = 0; i < 50; i++) {
    const formula = page.locator('.turn .paper-math').nth(i)
    if (!await formula.locator('.katex').count()) {
      await formula.scrollIntoViewIfNeeded()
      await formula.locator('.katex').waitFor({ state: 'attached' })
    }
  }
  await paints(page)
  sample('P27.longtasks', (await formulas()).tasks)
  await page.locator('.sd-head [aria-label="New chat"]').click()
  // P07 idle starts once the new chat has its real sending context. Every
  // commit between a key and the observed frames still counts, even reloads.
  await page.locator('.cmp--home[data-context-ready=true] .cmp__field').waitFor()
}

async function keypresses(page: Page, sample: Sample, mode: 'idle' | 'streaming') {
  const field = page.locator('.cmp__field:visible').first()
  await field.focus()
  await paints(page)
  await page.evaluate(() => {
    const probe = globalThis as RenderProbe
    probe.paperCommits = 0
    probe.paperRenderCount = () => { probe.paperCommits = (probe.paperCommits ?? 0) + 1 }
  })
  for (const letter of 'reading') {
    const started = await page.evaluate(() => {
      const probe = globalThis as RenderProbe
      document.addEventListener('keydown', event => { performance.mark('chat-key', { startTime: event.timeStamp }) }, { once: true })
      document.addEventListener('input', () => requestAnimationFrame(() => performance.mark('chat-frame')), { once: true })
      return probe.paperCommits ?? 0
    })
    await field.press(letter)
    await paints(page)
    const measured = await page.evaluate(() => {
      const elapsed = performance.measure('chat-key-cost', 'chat-key', 'chat-frame').duration
      performance.clearMarks('chat-key')
      performance.clearMarks('chat-frame')
      performance.clearMeasures('chat-key-cost')
      return { elapsed, commits: (globalThis as RenderProbe).paperCommits ?? 0 }
    })
    sample('P07.' + mode, measured.elapsed)
    sample('P07.' + mode + '.renders', measured.commits - started)
  }
  await page.evaluate(() => {
    delete (globalThis as RenderProbe).paperRenderCount
    delete (globalThis as RenderProbe).paperCommits
  })
  await field.fill('')
  await paints(page)
}

async function durations(session: CDPSession) {
  const { metrics } = await session.send('Performance.getMetrics')
  function get(name: string) {
    const value = metrics.find(m => m.name === name)?.value
    if (value === undefined) {throw new Error('Missing Chromium timing ' + name)}
    return value * 1000
  }
  return { script: get('ScriptDuration'), task: get('TaskDuration'), clock: get('Timestamp') }
}

async function writes(page: Page) {
  await page.locator('.tx-live').first().evaluate(element => {
    let frame = 0, last = -1, count = 0, peak = 0, writes = 0, replacements = 0
    let token = 0
    const tick = () => { frame++; token = requestAnimationFrame(tick) }
    tick()
    const initial = element.querySelector('p')?.firstChild
    const observer = new MutationObserver(batch => {
      if (!batch.length) {return}
      // Count one render per commit, not one per changed Markdown node.
      if (!initial?.isConnected) {replacements++}
      if (last !== frame) { count = 0; last = frame }
      count++
      writes++
      peak = Math.max(peak, count)
    })
    observer.observe(element, { subtree: true, childList: true, characterData: true })
    ;(globalThis as RenderProbe).stopFrames = () => {
      observer.disconnect()
      cancelAnimationFrame(token)
      return { writes, peak, replacements }
    }
  })
  return async () => page.evaluate(() => {
    const finish = (globalThis as RenderProbe).stopFrames
    if (!finish) { throw new Error('Missing chat probe.') }
    return finish()
  })
}

function pump(app: ElectronApplication, ms: number) {
  return app.evaluate((_, duration) => globalThis.paperChatHarness.pumpAnswer(duration), ms)
}
async function grow(app: ElectronApplication, page: Page, length: number) {
  await app.evaluate((_, target) => globalThis.paperChatHarness.growAnswer(target, 1), length)
  await page.waitForFunction(size => document.querySelector('.tx-live')?.textContent?.length === size - 1, length, { timeout: 500 })
  await paints(page)
}

async function costWindow(app: ElectronApplication, page: Page, session: CDPSession, sample: Sample, length: number) {
  await grow(app, page, length)
  const finished = await writes(page)
  const start = await durations(session)
  const input = await pump(app, 2000)
  await paints(page)
  const end = await durations(session)
  const result = await finished()
  if (!result.writes) {throw new Error('Streaming produced no DOM writes.')}
  sample('P16.max_per_frame', result.peak)
  sample('P16.writes_per_s', result.writes * 1000 / input.duration)
  sample('P16.chunks_per_s', input.chunks * 1000 / input.duration)
  sample('P17.replacements', result.replacements)
  // Aggregate rather than comparing two individual sub-millisecond clocks.
  // Includes all renderer script in a 2 s window, including scroll handling.
  const average = (end.script - start.script) / result.writes
  sample('P17.at_' + length, average)
  return average
}


async function follow(app: ElectronApplication, page: Page, sample: Sample) {
  const panel = page.locator('.ch-scroll')
  const gap = () => panel.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)
  sample('P19.follow_px', await gap())
  await panel.hover()
  await page.mouse.wheel(0, -600)
  await page.waitForFunction(() => {
    const sc = document.querySelector('.ch-scroll')
    return !!sc && sc.scrollHeight - sc.scrollTop - sc.clientHeight > 240
  })
  await page.waitForTimeout(500)
  const before = await panel.evaluate(node => node.scrollTop)
  // Append enough real content to move at least one line under the reader.
  await grow(app, page, 11_000)
  sample('P19.drift_px', Math.abs(before - await panel.evaluate(node => node.scrollTop)))
  await page.locator('.cmp-latest:visible').first().click()
  await page.waitForFunction(() => {
    const sc = document.querySelector('.ch-scroll')
    return !!sc && sc.scrollHeight - sc.scrollTop - sc.clientHeight < 3
  })
  sample('P19.jump_px', await gap())
}

async function taskWindow(app: ElectronApplication, page: Page, session: CDPSession,
  ms: number, metric: string, sample: Sample) {
  const observe = await costs(page)
  const start = await durations(session)
  const input = await pump(app, ms)
  const end = await durations(session)
  const elapsed = end.clock - start.clock
  if (!(input.chunks > 0) || elapsed < ms * 0.99) {throw new Error('Synthetic BB stream ended early.')}
  sample(metric + '.task_pct', (end.task - start.task) * 100 / elapsed)
  sample(metric + '.task_ms_per_chunk', (end.task - start.task) / input.chunks)
  sample(metric + '.script_ms_per_chunk', (end.script - start.script) / input.chunks)
  sample(metric + '.longtasks', (await observe()).tasks)
  sample(metric + '.input_hz', input.chunks * 1000 / input.duration)
}

async function startTurn(page: Page) {
  await page.locator('.cmp--home[data-context-ready=true] .cmp__field').fill('New question')
  await page.locator('.cmp--home .cmp-go').click()
  await page.locator('.ch-dock .cmp-go[aria-label=Stop]').waitFor()
  await page.locator('.tx-live').waitFor({ state: 'attached' })
}

async function stopTurn(page: Page, sample: Sample) {
  const button = page.locator('.ch-dock .cmp-go[aria-label=Stop]')
  const elapsed = await button.evaluate(node => new Promise<number>((resolve, reject) => {
    const started = performance.now()
    const frame = () => {
      if (!document.querySelector('.tx-caret')) {resolve(performance.now() - started)}
      else if (performance.now() - started > 5000) {reject(new Error('Cursor did not freeze.'))}
      else {requestAnimationFrame(frame)}
    }
    if (!('click' in node)) {throw Error('Expected stop button')}
    node.click()
    requestAnimationFrame(frame)
  }))
  sample('P14.cursor', elapsed)
  await page.locator('.stopped').first().waitFor()
}

async function journal(app: ElectronApplication, sample: Sample, offset: number) {
  // The actual renderer flushes its private buffer after 2.5 seconds.
  await new Promise(resolve => { setTimeout(resolve, 2700) })
  const rows = await app.evaluate((_, from) => globalThis.paperChatHarness.paperChatMetrics.slice(from), offset)
  for (const { metric, ms } of rows) {
    if (['P07', 'P08', 'P12', 'P13', 'P14', 'P27', 'P33'].includes(metric)) {sample(metric, ms)}
    if (metric === 'P17') {sample('P17.draw_ms', ms)}
  }
  for (const name of ['P07', 'P08', 'P14', 'P27']) {
    if (!rows.some(row => row.metric === name)) {throw new Error('Missing chat timing ' + name)}
  }
  sample('P27.typeset', rows.filter(row => row.metric === 'P27').length)
}

/**
 * Requires desktop.ready(..., 'chat'). All BB deliveries here are synthetic.
 * No request to a provider, shell command, or real user profile is permitted.
 * The runner applies the requested Chromium CPU slowdown before this call.
 */
export async function stream(app: ElectronApplication, page: Page, sample: Sample, options: Options) {
  const offset = await app.evaluate(() => {
    const host = globalThis.paperChatHarness
    if (!host?.paperStream) {throw new Error('Chat timing requires the isolated provider fixture.')}
    host.paperStream.manual = true
    return host.paperChatMetrics.length
  })
  sample('chat.synthetic', 1)
  sample('chat.throttle', options.rate)
  const session = await page.context().newCDPSession(page)
  const resources = (name: string, work: () => Promise<void>) =>
    options.resources ? monitor(app, name, work, sample) : work()
  try {
    await session.send('Performance.enable')
    await history(app, page, sample)
    await keypresses(page, sample, 'idle')
    await startTurn(page)
    if (options.resources) {await resources('C04', () => page.waitForTimeout(10_000))}

    const early = await costWindow(app, page, session, sample, 500)
    const late = await costWindow(app, page, session, sample, 10_000)
    if (!(early > 0)) {throw new Error('Missing duration for first streaming window.')}
    sample('P17.ratio', late / early)
    await follow(app, page, sample)
    await Promise.all([pump(app, 2000), keypresses(page, sample, 'streaming')])
    await resources('C05', () => taskWindow(app, page, session, options.ci ? 2500 : 10_000, 'P18', sample))
    await stopTurn(page, sample)

    if (options.long) {
      // A fresh answer keeps the ten-minute run under BB's 32,768-character
      // fragment limit. Each 20 ms event adds one character to the answer.
      await page.locator('.sd-head [aria-label="New chat"]').click()
      await startTurn(page)
      await resources('C14.stream', async () => {
        await taskWindow(app, page, session, 60_000, 'C14.stream.first', sample)
        await taskWindow(app, page, session, 480_000, 'C14.stream.middle', sample)
        await taskWindow(app, page, session, 60_000, 'C14.stream.last', sample)
      })
      await stopTurn(page, sample)
    }
    await journal(app, sample, offset)
  } finally {
    await session.detach()
    await app.evaluate(() => { globalThis.paperChatHarness.paperStream.manual = false })
  }
}
