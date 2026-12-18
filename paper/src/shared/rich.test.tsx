import { render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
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
    '- **Self-attention.** Формула: $$\\text{Attention}(Q,K,V)=\\text{softmax}\\!\\left(\\frac{QK^\\top}{\\sqrt{d_k}}\\right)V$$',
    '- Размерность $d_{model} + a_1 + b_2$ и $P(x_{t+1} \\mid x_1, \\dots, x_t)$.',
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
  expect(blocks[0]?.textContent).toContain('\\text{softmax}\\!\\left(')
  expect(inlines).toHaveLength(2)
  expect(inlines[0]?.textContent).toBe('d_{model} + a_1 + b_2')
  expect(container.querySelector('em')).toBeNull()
  expect(container.querySelector('code')?.textContent).toBe('$not_math$')
  expect(container.querySelector('pre code')?.textContent).toContain('$$not_rendered_in_code$$')
})
