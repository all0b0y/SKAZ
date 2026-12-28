// Агент ждёт ответа, а человек пишет его в обычное поле. И поздний ответ не уходит дважды.
import { act, fireEvent, screen } from '@testing-library/react'
import { beforeEach, expect, it } from 'vitest'
import { bridge, field, h, makeChat, shell, sleep } from './harness'
import type { Ask } from './harness'
import Chats from '../chats/index'
import { go } from '../shared/state'
import { invalidate } from '../shared/network'
import { fake } from './fakes'

const ask = (id: string, more: any = {}) => fake<object>({ id, kind: 'question', title: 'Какую версию взять?', detail: null, status: 'pending', effect: null, decisions: [], undoable: false,
  late: false, answer: null, questions: [{ id, prompt: 'Какую версию взять?', options: [{ value: '0', label: 'Первую', description: null }, { value: '1', label: 'Вторую', description: null }],
    multiSelect: false, allowFreeText: true, required: true }], ...more })
const original = bridge.bbCapability
let answers: Array<Ask> = []
let reply: () => object
let n = 0
async function open(interactions: Array<object>, state = 'answering') {
  h.calls.length = 0; h.queue = []; h.sources = null; h.failSend = false
  h.chat = makeChat(1, state); h.chat.id = 'typed' + ++n
  h.interactions = interactions
  go('chats', { c: h.chat.id })
  const view = shell()
  view.rerender(<Chats/>)
  await sleep(500)
}
const write = async (text: string, key: { key: string } = { key: 'Enter' }) => {
  fireEvent.change(field(), { target: { value: text, selectionStart: text.length } })
  await sleep(50)
  fireEvent.keyDown(field(), key)
  await sleep(300)
}
const sends = () => h.calls.filter(call => call.kind === 'bbChat' && call.op === 'send').map(call => fake<Ask>(call.arg))
beforeEach(() => {
  document.body.innerHTML = ''; invalidate(''); answers = []; reply = () => ({ kind: 'ok' })
  bridge.bbCapability = async request => {
    if (request.op !== 'product.answer') { return original(request) }
    answers.push(request)
    return reply()
  }
})

it('sends the words typed in the field as the answer the agent is waiting for', async () => {
  await open([ask('q-open')])
  expect(screen.getAllByText('Какую версию взять?').length).toBeGreaterThan(0)
  await write('Вторую, но без приложений')
  expect(answers).toEqual([{ op: 'product.answer', chatId: h.chat.id, interactionId: 'q-open', text: 'Вторую, но без приложений' }])
  expect(sends()).toEqual([])
  expect(field().value).toBe('')
})

it('says beforehand where the words will go', async () => {
  await open([ask('q-open')])
  fireEvent.change(field(), { target: { value: 'Вторую', selectionStart: 6 } })
  await sleep(100)
  const status = document.querySelector('.ch-dock__status')!.textContent
  expect(status).toMatch(/answer/iu)
  expect(status).not.toMatch(/queues/iu)
})

it.each([
  ['two cards wait', [ask('q-1'), ask('q-2')]],
  ['a permission waits too', [ask('q-1'), { id: 'web', kind: 'web_search', title: 'Search the web', detail: 'x', status: 'pending', effect: null, decisions: ['allow', 'deny'], undoable: false,
    webSearch: { query: 'x', engine: 'codex', searcher: null, science: false, browser: false } }]],
  ['the agent no longer waits', [ask('q-1', { late: true })]],
  ['it is the consent for a test', [ask('q-study-1', { purpose: 'study_consent' })]],
  ['the question is answered', [ask('q-1', { status: 'answered', answer: 'Первую' })]],
])('sends an ordinary message when %s', async (_name, interactions) => {
  await open(interactions)
  await write('Обычное сообщение')
  expect(answers).toEqual([])
  expect(sends().map(call => call.input.text)).toEqual(['Обычное сообщение'])
})

it('sends an ordinary message when it carries a source', async () => {
  await open([ask('q-open')])
  h.mentions.materials = [{ id: 'mat-1', title: 'Лекция' }]
  fireEvent.change(field(), { target: { value: '@Лек', selectionStart: 4 } })
  await sleep(250)
  fireEvent.keyDown(field(), { key: 'Enter' })
  await sleep(200)
  await write(field().value + ' вот отсюда')
  h.mentions.materials = []
  expect(answers).toEqual([])
  expect(sends()).toHaveLength(1)
  expect(sends()[0]!.input.mentions).toHaveLength(1)
})

it('gives the words back when the answer did not get through', async () => {
  await open([ask('q-open')])
  reply = () => { throw new Error('The question could not be answered.') }
  await write('Мой длинный ответ')
  expect(answers).toHaveLength(1)
  expect(field().value + document.body.textContent).toContain('Мой длинный ответ')
  expect(sends()).toEqual([])
})

const number = '3f2b8c1e-52a4-5d0e-9a51-0c6f1f2f9f11'
it('sends the words once as a message when the question expired meanwhile', async () => {
  await open([ask('q-open')])
  reply = () => ({ kind: 'message', text: 'Мой ответ на вопрос: Вторую', requestId: number })
  await write('Вторую')
  expect(sends().map(call => [call.input.text, call.requestId])).toEqual([['Мой ответ на вопрос: Вторую', number]])
  expect(field().value).toBe('')
})

it('repeats a late answer under the same send number', async () => {
  await open([ask('q-late', { late: true })], 'idle')
  reply = () => ({ kind: 'message', text: 'Мой ответ на вопрос: Первую', requestId: number })
  h.failSend = true
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Первую/u })) })
  await sleep(300)
  h.failSend = false
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Первую/u })) })
  await sleep(300)
  expect(sends().map(call => call.requestId)).toEqual([number, number])
})
