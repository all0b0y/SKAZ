import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Blocks, hideTokens, LiveParagraph, markAt, settle, wholeWords, withoutMarks } from './liveMarkdown'
import Rich from './rich'

vi.mock('./markdown', () => ({ mathematical: (text: string) => text }))
afterEach(cleanup)

const answer = [
  '⟦knowledge⟧## Что такое **энтропия**',
  '',
  'Это *мера* беспорядка: `S = k ln W`. Она **не убывает ⟦m:mat-a:3|энтропия | растёт⟧** в замкнутой системе, см. [статью](https://example.org/a_b) и ***вот это***.',
  '',
  '1. **Первый** факт ⟦m:mat-a:3|слова⟧.',
  '2. Второй факт ⟦m:mat-b:1⟧ и __жирный__ текст',
  '   - вложенный `код` ~~нет~~',
  '   - ещё один',
  '',
  'Отступление между пунктами.',
  '',
  '3. Третий пункт',
  '',
  'Вот таблица:',
  '| Система | Итог |',
  '|---|:--:|',
  '| Открытая ⟦m:mat-b:2|a | b⟧ | **растёт** |',
  '| Закрытая | `0` |',
  '',
  '> Цитата с *курсивом*',
  '',
  '```py',
  'a = 2 ** 3  # **не жирный**',
  '```',
  '',
  'Цена 5 * 3 = 15, snake_case_name и конец.',
].join('\n')

function show(text: string, live: boolean, words = live) {
  const marks: Array<React.ReactNode> = []
  const put = () => markAt(marks.push(<b className="cite">[c]</b>) - 1)
  const blocks = new Blocks()
  const clean = hideTokens(withoutMarks(text), put)
  blocks.update(words ? wholeWords(clean) : clean)
  const { container } = render(<>{blocks.done.map((block, i) => <Rich key={i} text={block} inline={false} marks={marks} />)}
    <Rich text={live ? settle(blocks.last, true) : blocks.last} inline={false} marks={marks} /></>)
  const found = { html: container.innerHTML, text: container.textContent ?? '', carets: container.querySelectorAll('.tx-caret').length,
    prose: [...container.querySelectorAll('*')].filter(node => !node.closest('code')).flatMap(node => [...node.childNodes])
      .map(node => node.nodeType === 3 ? node.textContent : '').join('') }
  cleanup()
  return found
}

it.each([true, false])('never shows Markdown signs or citation tokens, whatever the moment of the stream (whole words: %s)', words => {
  const bad: Array<string> = []
  let before = ''
  for (let end = 1; end <= answer.length; end++) {
    const { prose, carets } = show(answer.slice(0, end), true, words)
    const sign = /\*(?! 3)|`|~~|__|\[(?!c\])|\]\(|⟦|⟧|\||^#|[\uE000-\uF8FF]/mu.exec(prose)
    if (sign || carets > 1) {bad.push(JSON.stringify({ end, sign: sign?.[0], carets, near: prose.slice(-50) }))}
    before = prose
  }
  expect(bad).toEqual([])
  expect(before).toContain('snake_case_name и')
})

it('only adds words: nothing that was shown disappears', () => {
  let before = ''
  const lost: Array<string> = []
  for (let end = 1; end <= answer.length; end++) {
    const { text } = show(answer.slice(0, end), true)
    if (!text.startsWith(before.trimEnd())) {lost.push(JSON.stringify([end, before.slice(-40), text.slice(-40)]))}
    before = text
  }
  expect(lost).toEqual([])
})

it('keeps lists, tables and bold text whole around citations', () => {
  const { html } = show(answer, false)
  expect(html).toContain('<h2> Что такое <strong>энтропия</strong></h2>')
  expect(html).toContain('<strong>не убывает <b class="cite">[c]</b></strong>')
  expect(html).toContain('<li><p><strong>Первый</strong> факт <b class="cite">[c]</b>.</p></li>')
  expect(html).toContain('<ol start="3">')
  expect(html).toContain('<td>Открытая <b class="cite">[c]</b></td><td><strong>растёт</strong></td>')
  expect(html).toContain('a = 2 ** 3  # **не жирный**')
})

it.each([
  ['это **очень важ', 'это <strong>очень<span'],
  ['- один \n- ', '<ul><li><p>один'],
  ['Цена $5 и', 'Цена $5'],
  ['**Вывод.**⟦m:mat-a:1⟧ да', '<strong>Вывод.</strong><b class="cite">[c]</b>'],
  ['_курсив_⟦m:mat-a:1⟧ да', '<em>курсив</em><b class="cite">[c]</b>'],
  [String.raw`Формула $\frac{a`, 'Формула'],
  ['Текст\n-', '<p>Текст<span'],
  ['| А | Б |\n|--', ''],
])('draws %j without waiting for the closing sign', (text, html) => {
  const found = show(text, true).html
  if (html) {expect(found).toContain(html)}
  else {expect(found).toBe('')}
})

it.each(['**before. after**', '_before. after_', '`before. after`', '[before. after](https://example.org)'])(
  'caches up to the first safe sentence after %s and discards a corrected head', inline => {
    const paragraph = new LiveParagraph()
    const first = 'Words '.repeat(130) + inline + '.'
    const rest = 'Final sentence. '.repeat(60)
    expect(paragraph.update(first + ' ' + rest)).toBe(rest)
    expect(paragraph.pieces).toEqual([first])
    expect(paragraph.update('A correction.')).toBe('A correction.')
    expect(paragraph.pieces).toEqual([])
  },
)

it.each(['**', '_', '`', '['])('does not cache text inside an open %s', start => {
  const paragraph = new LiveParagraph()
  const text = 'The beginning ' + start + 'Long sentence. '.repeat(120)
  expect(paragraph.update(text)).toBe(text)
  expect(paragraph.pieces).toEqual([])
})
