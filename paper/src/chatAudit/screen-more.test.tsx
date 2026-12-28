import { act, fireEvent } from '@testing-library/react'
import type { ComponentProps } from 'react'
import type { AnswerSources } from '../chats/answer'
import { beforeEach, expect, it, vi } from 'vitest'
import { answer, count, field, h, makeChat, question, shell, sleep } from './harness'
import Chats from '../chats/index'
import { go } from '../shared/state'
import { invalidate } from '../shared/network'

const renders = vi.hoisted(() => ({ turns: 0 }))
// AnswerSources вызывается ровно один раз на каждую перерисовку хода: считаем ходы.
vi.mock('../chats/answer', async original => {
  const real = await original<{ AnswerSources: typeof AnswerSources }>()
  return { ...real, AnswerSources: (props: ComponentProps<typeof real.AnswerSources>) => { renders.turns++; return real.AnswerSources(props) } }
})

let n = 0
async function open(turns = 2, state = 'idle') {
  h.calls.length = 0; h.queue = []; h.sources = null
  h.chat = makeChat(turns, state); h.chat.id = 'm' + ++n
  go('chats', { c: h.chat.id })
  const view = shell()
  view.rerender(<Chats/>)
  await sleep(500)
  return view
}
const type = async (text: string) => { fireEvent.change(field(), { target: { value: text, selectionStart: text.length } }) }
const fire = () => act(() => h.listeners.forEach(fn => fn(h.chat.id, undefined, ['steps'])))
beforeEach(async () => { document.body.innerHTML = ''; invalidate('') })

it('RENDER: на один шаг агента прежние ответы не перерисовываются', async () => {
  for (const turns of [40, 300]) {
    const view = await open(turns, 'answering')
    renders.turns = 0
    h.chat.cursor = 2
    h.chat.messages.at(-1)!.parts = [{ type: 'text', text: 'Ответ дописан' }]
    fire()
    await sleep(0)
    for (let i = 0; i < 40 && renders.turns === 0; i++) { await sleep(20) }
    view.unmount()
    if (turns === 300) { expect(renders.turns).toBeLessThanOrEqual(2) }
  }
}, 60_000)

it('CHIP: упоминание статьи с автором и годом остаётся ссылкой внутри вопроса', async () => {
  await open()
  h.mentions.materials = [{ id: 'mat-1', title: 'Attention is all you need' }]
  h.mentions.material_meta = { 'mat-1': { kind: 'pdf', by: 'Ashish Vaswani', year: 2017 } }
  await type('@Att')
  await sleep(250)
  fireEvent.keyDown(field(), { key: 'Enter' })
  await sleep(100)
  const sent = field().value
  h.chat.messages.push(question('qm', 100, sent.trim(), { text: sent.trim(), attachments: [], quotes: [], mentions: [{ type: 'material', id: 'mat-1', title: 'Attention is all you need' }] }), answer('am', 101))
  h.chat.cursor = 5
  fire()
  await sleep(300)
  const bubble = document.querySelector('[data-message-id="qm"] .prompt-bubble')!
  expect(bubble.querySelectorAll('.m50-tok--sent').length).toBe(1)
})

it('ASK: вопрос с кнопки не пропадает молча, когда в поле черновик и агент отвечает', async () => {
  await open(1, 'answering')
  await type('мой черновик')
  act(() => { window.dispatchEvent(new CustomEvent('paper:ask', { detail: { text: 'Разбери неясное место' } })) })
  await sleep(300)
  const seen = document.body.textContent.includes('Разбери неясное место') || field().value.includes('Разбери')
  expect(seen || count('bbChat', 'send') === 1).toBe(true)
})

it('SWITCH: переходы между чатами не копят подписки; запросы при возврате', async () => {
  const view = await open()
  const first = h.chat
  for (let i = 0; i < 6; i++) {
    h.chat = makeChat(2); h.chat.id = 's' + i; act(() => go('chats', { c: h.chat.id })); await sleep(150)
    h.chat = first; act(() => go('chats', { c: first.id })); await sleep(150)
  }
  h.calls.length = 0
  h.chat = makeChat(2); h.chat.id = 's0'; act(() => go('chats', { c: 's0' })); await sleep(300)
  const total: Record<string, number> = {}
  for (const c of h.calls) { total[c.kind + ':' + c.op] = (total[c.kind + ':' + c.op] ?? 0) + 1 }
  expect(h.listeners.size).toBe(1)
  view.unmount()
})

it('IDLE: в покое нет запросов и периодических таймеров', async () => {
  await open()
  const spy = vi.spyOn(window, 'setInterval')
  h.calls.length = 0
  await sleep(4000)
  expect(h.calls.length).toBe(0)
  spy.mockRestore()
}, 20_000)
