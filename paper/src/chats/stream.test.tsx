import { render, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { LiveText, StreamingText } from './stream'

vi.mock('../core', () => ({ mark: vi.fn() }))

function setup() {
  const bus = new LiveText()
  const { container } = render(<StreamingText bus={bus} stopped={false} />)
  const write = (text: string) => bus.push({ turnId:'t', items:[
    { fragmentId:'first', firstSeq:1, lastSeq:2, createdAt:1, text },
  ] })
  return { container, write }
}

it.each(['```skaz-block','1. ```JSON','  ```'])('conceals a growing block in %s without losing adjacent text', async fence => {
  const {container,write} = setup()
  const prefix = 'Start\n' + fence + '\r\n  {"type":"steps"'
  write(prefix)
  await waitFor(() => expect(container.textContent).toBe('Start\nPreparing block…'))
  write(prefix + '}\n  ```\nTail')
  await waitFor(() => expect(container.textContent).toBe('Start\nPreparing block…\nTail'))
})

it.each(['mermaid', 'text', ''])('keeps the diagram source out of streaming prose with label %s', async label => {
  const {container, write} = setup()
  write('```' + label + '\nflowchart LR\nA --> B')
  await waitFor(() => expect(container.textContent).toBe('Preparing diagram…'))
})

it('preserves normal code, including nested examples', async () => {
  const {container, write} = setup()
  const code = '```ts\n{"type":"steps"}\n```\n```json\n[1,2,3]\n```'
  write(code)
  await waitFor(() => expect(container.textContent).toBe(code))
})
