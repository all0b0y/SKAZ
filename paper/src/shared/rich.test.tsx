import { render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { markAt } from './liveMarkdown'
import Rich from './rich'

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    disconnect() {}
  })
})
afterEach(() => { vi.unstubAllGlobals() })

it('keeps display and inline TeX formulas intact inside lists and prose without Markdown splitting them', () => {
  const md = [
    String.raw`- **Self-attention.** Формула: $$\text{Attention}(Q,K,V)=\text{softmax}\!\left(\frac{QK^\top}{\sqrt{d_k}}\right)V$$`,
    String.raw`- Размерность $d_{model} + a_1 + b_2$ и $P(x_{t+1} \mid x_1, \dots, x_t)$.`,
    '',
    'В коде `$not_math$` остаётся кодом.',
    '',
    '```tex',
    '$$not_rendered_in_code$$',
    '```',
  ].join('\n')
  const { container } = render(<Rich text={md} inline={false} />)
  const blocks = [...container.querySelectorAll('.paper-math.block')]
  const inlines = [...container.querySelectorAll('.paper-math:not(.block)')]
  expect(blocks).toHaveLength(1)
  expect(blocks[0]?.textContent).toContain(String.raw`\text{softmax}\!\left(`)
  expect(inlines).toHaveLength(2)
  expect(inlines[0]?.textContent).toBe('d_{model} + a_1 + b_2')
  expect(container.querySelector('em')).toBeNull()
  expect(container.querySelector('code')?.textContent).toBe('$not_math$')
  expect(container.querySelector('pre code')?.textContent).toContain('$$not_rendered_in_code$$')
})

it('preserves currency values and ranges while still shielding real TeX delimiters', () => {
  const md = [
    'Price range is $5-$10 and cost $5 and $x_1 + y_2$.',
    String.raw`Also \(a_1 + b_1\) and \[c_1 = d_1\].`,
  ].join('\n\n')
  const { container } = render(<Rich text={md} inline={false} />)
  expect(container.textContent).toContain('$5-$10')
  expect(container.textContent).toContain('$5')
  const inlines = [...container.querySelectorAll('.paper-math:not(.block)')].map(el => el.textContent)
  expect(inlines).toEqual(['x_1 + y_2', 'a_1 + b_1'])
  const blocks = [...container.querySelectorAll('.paper-math.block')].map(el => el.textContent)
  expect(blocks).toEqual(['c_1 = d_1'])
})

// An answer of 22 December: the second and third citations showed as empty brackets, only because it also had a formula.
it('keeps every citation in an answer that has a formula', () => {
  const marks = [1, 2, 3, 4].map(number => <sup key={number}>{number}</sup>)
  const md = marks.map((_, index) => `Fact ${markAt(index)}.`).join('\n\n') + '\n\nOhm: $I = U/R$.'
  const { container } = render(<Rich text={md} marks={marks} inline={false} />)
  expect([...container.querySelectorAll('sup')].map(mark => mark.textContent)).toEqual(['1', '2', '3', '4'])
  expect(container.querySelector('.paper-math')?.textContent).toBe('I = U/R')
  expect(container.textContent).not.toMatch(/[⸨⸩\uE000-\uF8FF\uFDD0\uFDD1]/u)
})
