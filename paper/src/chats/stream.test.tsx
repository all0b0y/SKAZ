import { render, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { LiveText, StreamingText } from './stream'
import Rich from '../shared/rich'

// The app loads the renderer before the first answer. Tests take it directly.
vi.mock('../shared/markdown', async load => ({ ...await load<{prepareMarkdown: () => void}>(),
  Formatted: (props: { text: string; marks?: ReadonlyArray<ReactNode>; inline?: boolean }) => <Rich {...props} inline={props.inline ?? false} /> }))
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

it('preserves literal knowledge markers in inline and fenced code while streaming and after Stop', async () => {
  const bus = new LiveText()
  const view = render(<StreamingText bus={bus} stopped={false} />)
  const text = '⟦knowledge⟧План на 2 часа\n\n`⟦knowledge⟧`\n\n~~~text\n⟦knowledge⟧\n~~~\n\nДалее '
  bus.push({turnId:'t',items:[{fragmentId:'first',firstSeq:1,lastSeq:2,createdAt:1,text}]})
  await waitFor(()=>expect(view.container.textContent).toContain('Далее'))
  const check = () => {
    expect(view.container.querySelectorAll('.kb-cite.is-own')).toHaveLength(1)
    expect([...view.container.querySelectorAll('code')].map(c=>c.textContent)).toEqual(['⟦knowledge⟧','⟦knowledge⟧'])
  }
  check()
  view.rerender(<StreamingText bus={bus} stopped />)
  check()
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

it('L01 keeps cumulative fragments from the preceding question out of a Send now reply', async () => {
  const bus = new LiveText()
  const {container} = render(<StreamingText bus={bus} stopped={false} questionSeq={25} />)
  bus.push({turnId:'t',items:[
    {fragmentId:'a',firstSeq:11,lastSeq:31,createdAt:20,text:'Earlier reply '},
    {fragmentId:'b',firstSeq:34,lastSeq:40,createdAt:40,text:'Next answer '},
  ]})
  await waitFor(()=>expect(container.textContent?.trim()).toBe('Next answer'))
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

it('retains completed sentences and a backward selection across the split in one growing paragraph', async () => {
  const { container, write } = setup()
  const sentence = 'The pressure rises. '
  const start = sentence.repeat(70)
  write(start)
  await waitFor(() => expect(container.textContent).toBe(start.trimEnd()))
  const node = container.querySelector('p')!.firstChild!
  const selection = window.getSelection()!
  selection.setBaseAndExtent(node, 1360, node, 120)
  const text = start + sentence.repeat(17)
  write(text)
  await waitFor(() => expect(container.textContent).toBe(text.trimEnd()))
  const prefix = container.querySelector('p')!.firstChild!
  const frozen = prefix.textContent
  expect(frozen!.length).toBeLessThan(1360)
  expect(selection.toString()).toBe(text.slice(120, 1360))
  expect(selection.anchorNode).not.toBe(selection.focusNode)
  write(text + sentence.repeat(90) + 'More prose ')
  await waitFor(() => expect(container.textContent).toContain('More prose'))
  expect(container.querySelectorAll('p')).toHaveLength(1)
  expect(container.querySelector('p')!.firstChild).toBe(prefix)
  expect(prefix.textContent).toBe(frozen)
  expect(selection.toString()).toBe(text.slice(120, 1360))
  expect(selection.focusOffset).toBe(120)
})

it.each([
  'A **bold. phrase** with _emphasis. here_ and `words. here` and [link. text](https://example.org). ',
  'Long words with no sentence break ',
  'A **long bold sentence. ' + 'More words. '.repeat(145) + 'Final** sentence. ',
  'A paragraph. ## No heading. 1. No list. ',
  'Simple.    Another line. ',
])('matches completed formatting for a long paragraph %#', async sentence => {
  const { container, write } = setup()
  const text = sentence.repeat(Math.ceil(1800 / sentence.length)) + 'A final sentence.'
  const completed = render(<Rich text={text} inline={false} />)
  write(text + ' ')
  await waitFor(() => expect(container.querySelector('.tx-caret')).not.toBeNull())
  const copy = document.createElement('div')
  copy.append(container.querySelector('.tx-live')!.cloneNode(true))
  copy.querySelector('.tx-caret')?.remove()
  expect(copy.firstElementChild?.innerHTML).toBe(completed.container.innerHTML)
})

it('CH-36 keeps one selectable paragraph across very large runs, including marks and emoji', () => {
  const long = '🟠 Строка длинного ответа с кириллицей. '.repeat(1800)
  const {container} = render(<Rich text={'**Start** ' + long + 'tail'} inline={false} chatId="test" />)
  const paragraph = container.querySelector('p')!
  const expected = 'Start ' + long + 'tail'
  expect(paragraph.textContent === expected).toBe(true)
  expect(container.querySelectorAll('p')).toHaveLength(1)
  expect(paragraph.querySelector('strong')?.textContent).toBe('Start')
  const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const value = walker.currentNode.textContent!
    expect(value.length).toBeLessThanOrEqual(8192)
    expect(/[\uD800-\uDBFF]$/u.test(value)).toBe(false)
  }
  const selection = window.getSelection()!
  selection.selectAllChildren(paragraph)
  expect(selection.toString() === expected).toBe(true)
  selection.removeAllRanges()
})

it('CH-36 preserves graphemes in a long line without spaces', () => {
  const grapheme = '👩🏽‍🔬'
  const long = grapheme.repeat(3000)
  const {container} = render(<Rich text={long} inline={false} chatId="test" />)
  const nodes = container.querySelectorAll('p > span')
  expect(nodes.length).toBeGreaterThan(1)
  expect([...nodes].every(node => !node.textContent?.replaceAll(grapheme,''))).toBe(true)
  expect(container.textContent === long).toBe(true)
})

it('CH-36 restores a backward selection across inline runs as a paragraph grows', async () => {
  const {container,write} = setup()
  const head = 'слово '.repeat(1300)
  write(head)
  await waitFor(() => expect(container.textContent?.length).toBe(head.trimEnd().length))
  const start = container.querySelector('p')!.firstChild!
  const selection = window.getSelection()!
  selection.setBaseAndExtent(start,7100,start,502)
  const next = head + 'далее '.repeat(1800)
  write(next)
  await waitFor(() => expect(container.textContent?.length).toBe(next.trimEnd().length))
  expect(selection.toString() === head.slice(502,7100)).toBe(true)
  expect(selection.anchorNode).not.toBe(selection.focusNode)
  expect(selection.anchorNode).toBe(selection.getRangeAt(0).endContainer)
  selection.removeAllRanges()
})
