import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { Markdown } from './markdown'

beforeAll(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {} }))
  document.documentElement.dataset.hidden = 'true'
})
afterAll(() => {
  delete document.documentElement.dataset.hidden
  vi.unstubAllGlobals()
})

const source = 'flowchart LR\n  subgraph Источники\n    A[Книга] --> B[Заметка]\n  end\n  B --> C[Ответ]'
const fence = (code: string, language = 'mermaid') => ['~~~' + language, code, '~~~'].join('\n')

it.each(['mermaid', '', 'text'])('draws a Cyrillic subgraph from a closed "%s" fence with Pele', async language => {
  const { container } = render(<Markdown text={fence(source, language)} />)
  await waitFor(() => expect(container.querySelector('figure svg.pele')?.textContent).toContain('Заметка'))
  expect(container.querySelector('pre')).toBeNull()
})

it('keeps ordinary source inert even if it uses a diagram keyword inside', async () => {
  const { container } = render(<Markdown text={fence('const graph = 2\nflowchart LR', 'js')} />)
  await waitFor(() => expect(container.querySelector('pre code')?.textContent).toContain('const graph'))
  expect(container.querySelector('figure')).toBeNull()
})

it('recognises graph and sequenceDiagram without relying on a language tag', async () => {
  const { container } = render(<Markdown text={[
    fence('graph LR\n  A --> B', 'example'),
    fence('sequenceDiagram\n  User->>App: Hello', ''),
  ].join('\n\n')} />)
  await waitFor(() => expect(container.querySelectorAll('figure svg.pele')).toHaveLength(2))
})

it('rejects oversized input before a drawing is mounted', async () => {
  const { container } = render(<Markdown text={fence('flowchart LR\nA --> B\n%% ' + 'x'.repeat(50_000))} />)
  expect(await screen.findByRole('alert')).toBeTruthy()
  expect(container.querySelector('svg.pele')).toBeNull()
})

it('removes active content, outgoing links, CSS fetches and SMIL before attaching SVG', async () => {
  const { safeSvg } = await import('./diagram')
  expect(safeSvg('<svg/><svg/>')).toBeNull()
  const svg = safeSvg('<svg onload="unsafe()"><script>unsafe()</script><image href="https://example.org/"/>' +
    '<foreignObject>HTML</foreignObject><animate attributeName="href"/><a href="https://example.org/">' +
    '<rect fill="url(https://example.org/)" style="background:image-set(foo)"/></a><use href="#id"/></svg>')
  expect(svg?.querySelector('rect')).toBeTruthy()
  expect(svg?.querySelector('use')?.getAttribute('href')).toBe('#id')
  expect(svg?.outerHTML).not.toMatch(/unsafe|image|animate|foreignobject|example\.org|<a\b/i)
})

it('expands a copy in the Paper viewer, zooms, and returns to the same diagram', async () => {
  render(<div className="kb-app"><Markdown text={fence(source)} /></div>)
  const expand = await screen.findByRole('button', {name: 'Open full size'})
  fireEvent.click(expand)
  const dialog = screen.getByRole('dialog', {name: 'Diagram'})
  const svg = dialog.querySelector('svg.pele')
  expect(svg?.textContent).toContain('Книга')
  const width = Number(svg?.getAttribute('width'))
  fireEvent.click(within(dialog).getByRole('button', {name: 'Zoom in'}))
  expect(Number(svg?.getAttribute('width'))).toBeGreaterThan(width)
  fireEvent.keyDown(dialog, {key:'Escape'})
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(expand)
})

it('offers a short error, the source and a draft in the writable chat for a malformed diagram', async () => {
  const code = 'flowchart LR\nA["<b>Один</b>"] --> '
  const draft = vi.fn((event: WindowEventMap['paper:attach']) => event.preventDefault())
  window.addEventListener('paper:attach', draft)
  try {
    const {container, rerender} = render(<Markdown text={fence(code)} chatId="chat-a" />)
    expect((await screen.findByRole('alert')).textContent?.length).toBeLessThan(250)
    expect(screen.getByLabelText('Diagram source').textContent).toContain('<b>Один</b>')
    expect(container.querySelector('b')).toBeNull()
    fireEvent.click(screen.getByRole('button', {name:'Ask to fix'}))
    expect(draft.mock.calls[0]?.[0].detail).toMatchObject({chatId:'chat-a', quote:expect.stringContaining('Mermaid')})
    expect(draft.mock.calls[0]?.[0].detail.quote).not.toContain('<b>')
    rerender(<Markdown text={fence(code)} />)
    expect(screen.queryByRole('button', {name:'Ask to fix'})).toBeNull()
  } finally { window.removeEventListener('paper:attach', draft) }
})
