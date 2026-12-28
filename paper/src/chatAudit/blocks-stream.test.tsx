import './env'
import { render, cleanup } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { LiveText, StreamingText } from '../chats/stream'
import type { BbChatMessage } from '../types'
import { fake } from './fakes'

afterEach(cleanup)
const selfCheck = '```skaz-block\n{"type":"self_check","question":"Сколько?","options":["Два","Три"],"answer":1,"why":"Секретное объяснение"}\n```'
const message = (fragments: Array<string>) => fake<BbChatMessage>({
  id: 'm', seq: 1, role: 'assistant', created_at: '2026-12-27T00:00:00Z', engine: 'codex', model: null, state: 'streaming',
  parts: fragments.map(text => ({ type: 'text' as const, text })), failure: null, saved_page_id: null, input: null,
  bbAssistant: { turnId: 't', beforePartial: false, fragments: fragments.map((_, i) => ({ id: 'f' + i, partStart: i, partEnd: i + 1, sourceSeqStart: i + 1, sourceSeqEnd: i + 1 })) },
})

it('a finished block earlier in a running turn never shows its JSON and answer', () => {
  const view = render(<StreamingText bus={new LiveText()} answer={message(['Проверьте себя.\n\n' + selfCheck, 'Теперь ищу дальше.'])} stopped={false}/>)
  const text = view.container.textContent ?? ''
  expect(text).not.toContain('Секретное объяснение')
})

it('a ~~~ block is masked while it is being written', () => {
  const view = render(<StreamingText bus={new LiveText()} answer={message(['~~~skaz-block\n{"type":"self_check","why":"Секретное объяснение'])} stopped={false}/>)
  expect(view.container.textContent).not.toContain('Секретное объяснение')
})

it('a block inside a quotation is masked too, and ordinary code is not', () => {
  const quoted = selfCheck.split('\n').map(line => '> ' + line).join('\n')
  const view = render(<StreamingText bus={new LiveText()} answer={message(['Смотрите.\n\n' + quoted + '\n\nДальше.'])} stopped/>)
  expect(view.container.textContent).not.toContain('Секретное объяснение')
  expect(view.container.textContent).toContain('Дальше.')
  cleanup()
  const code = render(<StreamingText bus={new LiveText()} answer={message(['```python\nprint("answer")\n```\n\nКонец.'])} stopped/>)
  expect(code.container.textContent).toContain('print("answer")')
})

it('text after a canvas whose closing fence carries a source stays outside the canvas', () => {
  const body = '```skaz-canvas\n' + JSON.stringify({ updateComponents: { components: [{ id: 'root', component: 'Text', text: 'Схема' }] } }) + '\n``` ⟦m:mat-1:2⟧\n\nЭтот абзац идёт после схемы.'
  const view = render(<StreamingText bus={new LiveText()} answer={message([body])} stopped/>)
  expect(view.container.textContent).toContain('Этот абзац идёт после схемы.')
  expect(view.container.textContent).toContain('Схема')
})
