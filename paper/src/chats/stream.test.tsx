import { render, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { LiveText, StreamingText } from './stream'
import Rich from '../shared/rich'

// The app loads the renderer before the first answer. Tests take it directly.
vi.mock('../shared/markdown', async load => ({ ...await load<{prepareMarkdown: () => void}>(),
  Formatted: (props: { text: string; marks?: ReadonlyArray<ReactNode> }) => <Rich {...props} inline={false} /> }))
vi.mock('../core', () => ({ mark: vi.fn() }))

function setup() {
  const bus = new LiveText()
  const { container } = render(<StreamingText bus={bus} stopped={false} />)
  const write = (text: string) => bus.push({ turnId:'t', items:[
    { fragmentId:'first', firstSeq:1, lastSeq:2, createdAt:1, text },
  ] })
  const lines = () => [...container.querySelectorAll('p,li,h2,pre')].map(node => node.textContent)
  return { container, write, lines }
}

it.each(['```skaz-block','1. ```JSON','  ```'])('conceals a growing block in %s without losing adjacent text', async fence => {
  const {lines,write} = setup()
  const prefix = 'Start\n' + fence + '\r\n  {"type":"steps"'
  write(prefix)
  await waitFor(() => expect(lines()).toEqual(['Start', 'Preparing block…']))
  write(prefix + '}\n  ```\nTail')
  await waitFor(() => expect(lines()).toEqual(['Start', 'Preparing block…', 'Tail']))
})

it.each(['mermaid', 'text', ''])('keeps the diagram source out of streaming prose with label %s', async label => {
  const {container, write} = setup()
  write('```' + label + '\nflowchart LR\nA --> B')
  await waitFor(() => expect(container.textContent).toBe('Preparing diagram…'))
})

it('shows normal code as code, including nested examples', async () => {
  const {container, write} = setup()
  write('```ts\n{"type":"steps"}\n```\n```json\n[1,2,3]\n```')
  await waitFor(() => expect([...container.querySelectorAll('pre')].map(node => node.textContent))
    .toEqual(['{"type":"steps"}', '[1,2,3]']))
})

it('formats words as they arrive and keeps finished blocks in place', async () => {
  const {container, write} = setup()
  write('## Вывод\n\nЭто **очень важ')
  await waitFor(() => expect(container.querySelector('strong')?.textContent).toBe('очень'))
  const heading = container.querySelector('h2')
  expect(heading?.textContent).toContain('Вывод')
  write('## Вывод\n\nЭто **очень важно** ⟦m:mat-a:3|слова⟧ и дальше')
  await waitFor(() => expect(container.textContent).toContain('и'))
  expect(container.querySelector('strong')?.textContent).toBe('очень важно')
  expect(container.querySelector('.kb-cite')?.textContent).toBe('1')
  expect(container.querySelector('h2')).toBe(heading)
  expect(container.textContent).not.toMatch(/[*⟦⟧]|mat-a/u)
  // The rest of the last word comes after a short pause.
  await waitFor(() => expect(container.textContent).toContain('дальше'))
})

it('keeps the selection in a paragraph that is still growing', async () => {
  const {container, write} = setup()
  write('Первое слово и второе ')
  await waitFor(() => expect(container.querySelector('p')?.textContent).toContain('второе'))
  const node = container.querySelector('p')!.firstChild!
  window.getSelection()!.setBaseAndExtent(node, 0, node, 6)
  write('Первое слово и второе слово тоже ')
  await waitFor(() => expect(container.querySelector('p')?.textContent).toContain('тоже'))
  expect(window.getSelection()!.toString()).toBe('Первое')
})

it('preserves a backward selection when the last word appears after a pause', async () => {
  const {container, write} = setup()
  write('Первое слово и втор')
  await waitFor(() => expect(container.querySelector('p')?.textContent).toContain('слово'))
  const node = container.querySelector('p')!.firstChild!
  const selection = window.getSelection()!
  selection.setBaseAndExtent(node, 6, node, 0)
  await waitFor(() => expect(container.textContent).toContain('втор'))
  expect(selection.toString()).toBe('Первое')
  expect(selection.anchorOffset).toBe(6)
})
