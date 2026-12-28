import { chatTest as test, expect } from './fixture'
import { blockExamples, setBlockWidth, showBlocks } from './showBlocks'
import type { KbPage } from '../src/types'

test('E1–E15 and F1–F7 render checked answer blocks and keep their actions usable', async ({ app, page }) => {
  const examples = structuredClone(blockExamples)
  // Bind the example's page reference to a real note in this disposable library.
  const source = examples.concept_cards.sources[0]
  if (source?.type !== 'page') {throw new Error('Missing linked concept')}
  const title = source.page.title
  const id = await page.evaluate(async title => {
    const note = await window.skaz.request<KbPage>({ method: 'POST', path: '/kb/wiki/paper/note',
      body: { title, body: 'A linked example for the reading seminar.' } })
    if (!note.ok) {throw new Error(note.detail)}
    return note.data.id
  }, title)
  source.page = { id, title, kind: 'note' }
  await page.setViewportSize({ width: 1500, height: 900 })
  await showBlocks(app, page, Object.values(examples))
  const answer = page.locator('.turn.is-last')
  const figure = (kind: keyof typeof examples) => answer.locator('figure.b54[data-block="' + kind + '"]')
  const figures = answer.locator('figure.b54[data-block]')
  await expect(figures).toHaveCount(22)
  await expect(figures.locator('.b54-acts [aria-label="Copy"]')).toHaveCount(22)
  await expect(figures.locator('.b54-acts [aria-label="Ask about this"]')).toHaveCount(22)
  for (const kind of ['line_chart','formula','data_table','page_region','moment','self_check','gaps']) {
    await expect(figures.and(page.locator('[data-block="' + kind + '"]'))).toHaveCount(1)
  }

  await test.step('E1 · compare preserves row order and marks an empty cell', async () => {
    const { columns, rows } = examples.compare.block
    const table = figure('compare').locator('.b54-tw table')
    await expect(table.locator('thead th')).toHaveText(['', ...columns])
    await expect(table.locator('tbody th')).toHaveText(rows.map(row => row.label))
    await expect(table.locator('tbody td')).toContainText(rows.flatMap(row =>
      row.cells.map(cell => cell?.text ?? 'Not in your materials')))
    await expect(table.locator('td > .mut')).toHaveText('Not in your materials')
    await expect(table.locator('td:has(.mut) .kb-cite')).toHaveCount(0)
    await expect(table.locator('td button.kb-cite').first()).toBeVisible()
  })

  await test.step('E2 · pros and cons separate the evidence and adapt to their own column', async () => {
    const { pros, cons } = examples.pros_cons.block
    const sides = figure('pros_cons').locator('.b54-pc')
    await expect(sides.locator('h5')).toHaveText(['For', 'Against'])
    await expect(sides.locator('li > span')).toContainText([...pros, ...cons].map(item => item.text))
    await expect(sides.locator('.kb-cite.is-own')).toHaveText('General knowledge')
    for (const width of [360, 720]) {
      await setBlockWidth(page, width)
      expect(await figures.evaluateAll(items => [...new Set(items.map(item => item.clientWidth))])).toEqual([width])
      expect(await sides.evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length)).toBe(width === 360 ? 1 : 2)
    }
  })

  await test.step('E3 · verdict has a top rule and no repeated heading or evidence', async () => {
    const { verdict } = examples.verdict.block
    const view = figure('verdict')
    await expect(view.locator('.b54-h')).toHaveCount(0)
    await expect(view.locator('.b54-v')).toHaveCSS('border-top-width', '2px')
    await expect(view.locator('.b54-v > p')).toContainText(verdict.text)
    await expect(view.locator('.b54-v > div')).toHaveText(verdict.reason!)
    await expect(view.locator('.kb-cite')).toHaveCount(1)
  })

  await test.step('E4 · timeline retains an undated event and its hollow marker', async () => {
    const { events } = examples.timeline.block
    const items = figure('timeline').locator('ol.b54-tl > li')
    await expect(items.locator('time')).toHaveText(events.map(item => item.when ?? 'No date'))
    await expect(items.locator('div > b')).toHaveText(events.map(item => item.title))
    await expect(items.locator('div > p')).toHaveText(events.flatMap(item => item.text ? [item.text] : []))
    const undated = items.filter({ hasText: 'No date' })
    await expect(undated).toHaveClass('u')
    expect(await undated.locator('i').evaluate(el => getComputedStyle(el, '::before').boxShadow)).toContain('inset')
  })

  await test.step('E5 · steps use large numbers, titles and optional details', async () => {
    const { steps } = examples.steps.block
    const items = figure('steps').locator('ol.b54-st > li')
    await expect(items.locator('div > b')).toHaveText(steps.map(item => item.title))
    await expect(items.locator('div > p')).toHaveText(steps.flatMap(item => item.text ? [item.text] : []))
    expect(await items.first().evaluate(el => getComputedStyle(el, '::before').fontSize)).toBe('20px')
  })

  await test.step('E6 · cause chain stacks at 360 and flows across at 720 in the same window', async () => {
    const { nodes } = examples.cause_chain.block
    const chain = figure('cause_chain').locator('ol.b54-cc')
    await expect(chain.locator('li')).toContainText(nodes.map(item => item.text))
    await expect(chain.locator('small')).toHaveText(nodes.flatMap(item => item.label ? [item.label] : []))
    await setBlockWidth(page, 360)
    await expect(chain).toHaveCSS('grid-auto-flow', 'row')
    await setBlockWidth(page, 720)
    await expect(chain).toHaveCSS('grid-auto-flow', 'column')
    expect(await page.evaluate(() => innerWidth)).toBe(1500)
  })

  await test.step('E7 · definition shows a prominent term and a ruled example', async () => {
    const { term, also, definition, example } = examples.definition.block
    const view = figure('definition').locator('dl.b54-df')
    await expect(view.locator('dt')).toContainText(term)
    await expect(view.locator('dt')).toHaveCSS('font-size', '22px')
    await expect(view.locator('dt small')).toHaveText('also: ' + also.join(', '))
    await expect(view.locator('dd')).toContainText([definition.text, example!.text])
    await expect(view.locator('.ex')).toHaveCSS('border-left-style', 'solid')
  })

  await test.step('E8 · only a linked concept title opens its wiki page', async () => {
    const { cards } = examples.concept_cards.block
    const cells = figure('concept_cards').locator('.b54-cards > div')
    await expect(cells).toContainText(cards.map(card => card.text))
    const titles = cells.locator('b > button:not(.kb-cite)')
    await expect(titles).toHaveText(cards[0]!.name)
    await titles.click()
    const sheet = page.locator('.kb-aside__sheet')
    await expect(sheet.locator('.where')).toHaveText(title)
    await expect(sheet.getByLabel('Open page', { exact: true })).toBeVisible()
    await sheet.getByLabel('Close', { exact: true }).click()
    await expect(sheet.locator('.where')).toHaveCount(0)
  })

  await test.step('E9 · hierarchy renders all four nested levels and their connectors', async () => {
    const { nodes } = examples.hierarchy.block
    const tree = figure('hierarchy')
    for (const depth of [0, 1, 2, 3]) {
      const level = tree.locator('.b54-hi > li' + ' > ul > li'.repeat(depth))
      const expected = nodes.filter(node => node.depth === depth).map(node => node.text)
      await expect(level).toHaveCount(expected.length)
      await expect(level).toContainText(expected)
    }
    await expect(tree.locator('.b54-hi small')).toHaveText(nodes.flatMap(node => node.note ? [node.note] : []))
    expect(await tree.locator('.b54-hi ul li').first().evaluate(el => getComputedStyle(el, '::before').borderLeftStyle)).toBe('solid')
  })

  await test.step('E10 · glossary starts at eight and expands to seventeen terms', async () => {
    const { terms } = examples.glossary.block
    const view = figure('glossary')
    const names = view.locator('.b54-gl dt')
    await expect(names).toHaveText(terms.slice(0, 8).map(item => item.term))
    const more = view.getByRole('button', { name: '9 more terms' })
    await more.click()
    await expect(names).toHaveText(terms.map(item => item.term))
    await expect(view.locator('.b54-gl dd')).toContainText(terms.map(item => item.text))
    await expect(more).toHaveCount(0)
  })

  await test.step('E11 · key numbers distinguish the unit from the value', async () => {
    const { numbers } = examples.key_numbers.block
    const values = figure('key_numbers').locator('.b54-kn > div')
    await expect(values.locator('strong')).toContainText(numbers.map(item => item.value))
    await expect(values.locator('strong small')).toHaveText(numbers.flatMap(item => item.unit ? [item.unit] : []))
    await expect(values.locator('strong small')).toHaveCSS('font-size', '16px')
    await expect(values.locator('strong').first()).toHaveCSS('font-size', '34px')
    await expect(values.locator(':scope > span')).toContainText(numbers.map(item => item.label))
  })

  await test.step('E12 · striped comparison bars copy as a table and Ask appends without sending', async () => {
    const { block, markdown } = examples.chart
    const chart = figure('chart')
    const bars = chart.locator('.b54-bars .b54-bar')
    await expect(bars.locator('.num')).toHaveText(block.bars.map(bar => bar.display + block.unit))
    await expect(chart.locator('.b54-bar[data-alt]')).toHaveCount(block.bars.filter(bar => bar.alt).length)
    await expect(chart.locator('.b54-bar:not([data-alt]) i').first()).toHaveCSS('background-image', 'none')
    await expect(chart.locator('.b54-bar[data-alt] i').first()).toHaveCSS('background-image', /repeating-linear-gradient/)
    await expect(chart.locator('.b54-leg i.alt')).toHaveCSS('background-image', /repeating-linear-gradient/)
    const draft = page.locator('.ch-dock textarea.cmp__field')
    await draft.fill('Keep my question')
    const actions = chart.locator('.b54-acts')
    // Blocks above may still settle and move the chart from under a still pointer.
    await expect(async () => {
      await chart.hover()
      await expect(actions).toHaveCSS('opacity', '1', { timeout: 1000 })
    }).toPass()
    await page.mouse.move(1, 1)
    await expect(actions).toHaveCSS('opacity', '0')
    const copy = actions.getByRole('button', { name: 'Copy', exact: true })
    const ask = actions.getByRole('button', { name: 'Ask about this' })
    await chart.locator('.b54-leg button.kb-cite').last().focus()
    await page.keyboard.press('Tab')
    await expect(copy).toBeFocused()
    await expect(actions).toHaveCSS('opacity', '1')
    await page.keyboard.press('Enter')
    expect(markdown).toContain('| --- | --- |')
    expect(markdown).toContain('† ' + block.alt_label)
    await expect.poll(() => app.evaluate(() => {
      const host: object = globalThis
      return 'paperCopied' in host && typeof host.paperCopied === 'string' ? host.paperCopied : null
    })).toBe(markdown)
    await page.keyboard.press('Tab')
    await expect(ask).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(draft).toBeFocused()
    expect(await draft.inputValue()).toContain('Keep my question')
    expect(await draft.inputValue()).toContain(markdown)
    expect(await app.evaluate(() => globalThis.paperChatHarness.paperBB.some(request => request.op === 'send'))).toBe(false)
  })

  await test.step('E13 · quotation preserves the exact words, speaker and time', async () => {
    const { quote } = examples.quote.block
    const view = figure('quote').locator('.b54-q')
    expect(await view.locator('blockquote').textContent()).toBe('«' + quote.text + '»')
    await expect(view.locator('figcaption b')).toHaveText(quote.who!)
    await expect(view.locator('figcaption')).toContainText('Лекция 4, 18:22')
    await expect(view.locator('figcaption .kb-cite')).toHaveCount(1)
    expect((await view.locator('figcaption').innerText()).match(/18:22/g)).toHaveLength(1)
  })

  await test.step('E14 · disagreement separates the two positions from common ground', async () => {
    const { sides, agree } = examples.disagreement.block
    const comparison = figure('disagreement').locator('.b54-ds')
    await expect(comparison.locator('div > p')).toContainText(sides.map(side => side.text))
    await expect(comparison.locator('div > h5')).toContainText(['Обзор Cepeda', 'Лекция 4'])
    await expect(comparison.locator('p.agree')).toContainText('Both agree: ' + agree!.text)
    await expect(comparison.locator('p.agree .kb-cite')).toHaveCount(2)
  })

  await test.step('E15 · action items display ownership and dates without checkboxes', async () => {
    const { tasks } = examples.action_items.block
    const list = figure('action_items').locator('ul.b54-ai')
    await expect(list.locator('li > div')).toContainText(tasks.map(item => item.task))
    await expect(list.locator('li > span.you')).toHaveText('You')
    await expect(list.locator('li > span')).toHaveText(tasks.flatMap(item =>
      [item.owner_is_you ? 'You' : item.owner ?? 'Not said', item.due ?? 'No date']))
    await expect(list.locator('input, [role="checkbox"]')).toHaveCount(0)
  })
})
