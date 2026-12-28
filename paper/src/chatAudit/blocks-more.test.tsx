import './env'
import { render, cleanup, fireEvent, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Answer } from '../chats/answer'
import { AnswerBlock } from '../chats/blocks'
import { LiveCanvas } from '../chats/canvas'
import type { BbChatMessage, KbAnswerBlockPart } from '../types'
import { fake } from './fakes'

afterEach(() => { cleanup(); localStorage.clear() })
const canvasPart = (text: string): KbAnswerBlockPart => ({ type: 'answer_block', id: 'blk-bb-1', state: 'ready', sources: [], hidden: 0, error: null, raw: null, beside: false, link: null, markdown: text,
  block: fake({ kind: 'canvas', title: null, components: [{ id: 'root', component: 'Text', text }] }) })
const message = (parts: Array<unknown>, state = 'done') => fake<BbChatMessage>({ id: 'm', seq: 1, role: 'assistant', created_at: '2026-12-27T00:00:00Z', engine: 'codex', model: null, state, parts, failure: null, saved_page_id: null, input: null })

it('two blocks of one turn have distinct React keys', () => {
  const errors: Array<string> = []
  const spy = vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args.map(String).join(' ').slice(0, 200)) })
  render(<Answer message={message([canvasPart('one'), { type: 'text', text: 'mid' }, canvasPart('two')])} chatId="c" writable followUp={fake(() => {})} streaming={false}/>)
  spy.mockRestore()
  expect(errors.filter(e => e.includes('same key'))).toEqual([])
})

it('a stopped answer does not leave the self_check JSON with its answer', () => {
  const view = render(<Answer message={message([{ type: 'text', text: 'Вопрос:\n\n```skaz-block\n{"type":"self_check","question":"Сколько?","options":["Два","Три"],"answer":1,"why":"Секретное объяснение"}\n```' }], 'cancelled')} chatId="c" writable followUp={fake(() => {})} streaming={false}/>)
  expect(view.container.textContent).not.toContain('Секретное объяснение')
})

it('canvas markdown cannot make a remote image or a script link', async () => {
  await import('../shared/rich')
  const text = '**жирный** [x](javascript:alert(1)) ![p](https://evil.example/p.png) <img src=https://evil.example/q onerror=alert(1)> [w](https://example.org)\n\n```mermaid\ngraph TD; A-->B\n```'
  const view = render(<LiveCanvas body={JSON.stringify({ updateComponents: { components: [{ id: 'root', component: 'Text', text }] } })} closed/>)
  await waitFor(() => expect(view.container.querySelector('strong')).toBeTruthy(), { timeout: 8000 }); const links = [...view.container.querySelectorAll('a')].map(a => a.getAttribute('href'))
  expect(view.container.querySelectorAll('img').length).toBe(0)
  expect(links.filter(h => h?.startsWith('javascript:'))).toEqual([])
})

it('a chosen self_check option survives reopening the chat', () => {
  const part = fake<KbAnswerBlockPart>({ ...canvasPart(''), markdown: 'q', block: { kind: 'self_check', title: null, id: 'q', src: [], agent: true, question: 'Q', options: ['a', 'b'], answer: 0, why: 'w' } })
  const first = render(<AnswerBlock part={part} chatId="c" refs={() => null}/>)
  fireEvent.click(first.container.querySelector('button.o')!)
  first.unmount()
  const again = render(<AnswerBlock part={part} chatId="c" refs={() => null}/>)
  expect(again.container.querySelector('button.o')!.getAttribute('aria-pressed')).toBe('true')
})
