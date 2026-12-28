// Одно решение не перечитывает все карточки чата.
import { act, screen } from '@testing-library/react'
import { beforeEach, expect, it } from 'vitest'
import { bridge, h, makeChat, shell, sleep } from './harness'
import Chats from '../chats/index'
import { go } from '../shared/state'
import { invalidate } from '../shared/network'
import { fake } from './fakes'

const card = (id: string, title: string, more: any = {}) => fake<object>({ id, kind: 'wiki_edit', title, detail: null, status: 'allowed', effect: 'applied', decisions: [], undoable: true, requestId: 'r1',
  wiki: { action: 'edit', newTitle: null, linkingPages: 0, more: 0, changes: [] }, ...more })
const original = bridge.bbCapability
let answer: (since?: number) => object
let asked: Array<number | undefined> = []
let n = 0
async function open() {
  h.chat = makeChat(1); h.chat.id = 'delta' + ++n
  Object.assign(h.chat.messages[0]!, { bbRequestId: 'r1' })
  go('chats', { c: h.chat.id })
  const view = shell()
  view.rerender(<Chats/>)
  await sleep(500)
}
const changed = async () => { act(() => h.listeners.forEach(fn => fn(h.chat.id, undefined, ['product']))); await sleep(300) }
const steps = async () => {
  const summary = document.querySelector<HTMLButtonElement>('button.th__sum')!
  if (summary.getAttribute('aria-expanded') !== 'true') { act(() => summary.click()) }
  await sleep(50)
  return [...document.querySelectorAll('.call')].map(row => row.textContent)
}
beforeEach(() => {
  document.body.innerHTML = ''; invalidate(''); asked = []
  bridge.bbCapability = async request => {
    if (request.op !== 'product.list') { return original(request) }
    asked.push(request.since)
    return { kind: 'product', ...answer(request.since) }
  }
})

it('asks for the changes and puts them in the places of the old cards', async () => {
  const all = [card('a', 'Энтропия'), card('b', 'Энергия'), card('c', 'Работа')]
  answer = since => since === undefined ? { cursor: 10, interactions: all }
    : { cursor: since + 1, partial: true, interactions: since === 10 ? [card('b', 'Энергия', { status: 'undone', undoable: false })] : [card('d', 'Импульс')] }
  await open()
  const before = await steps()
  expect(asked).toEqual([undefined])
  await changed()
  const after = await steps()
  expect(asked).toEqual([undefined, 10])
  expect(after).toHaveLength(before.length)
  const at = before.findIndex(row => row.includes('Энергия'))
  expect(after[at]).toContain('Энергия')
  expect(after[at]).not.toBe(before[at])
  expect(after.filter((_, i) => i !== at)).toEqual(before.filter((_, i) => i !== at))
  await changed()
  expect(asked).toEqual([undefined, 10, 11])
  expect((await steps()).filter(row => row.includes('Импульс'))).toHaveLength(1)
})

it('replaces everything when the answer is not a part', async () => {
  answer = since => since === undefined ? { cursor: 10, interactions: [card('a', 'Энтропия'), card('b', 'Энергия')] } : { cursor: 3, interactions: [card('b', 'Энергия')] }
  await open()
  await changed()
  const rows = (await steps()).join('\n')
  expect(rows).toContain('Энергия')
  expect(rows).not.toContain('Энтропия')
  await changed()
  expect(asked).toEqual([undefined, 10, 3])
})

it('shows a new request of the agent that came as a change', async () => {
  answer = since => since === undefined ? { cursor: 1, interactions: [] } : { cursor: 2, partial: true, interactions: [{ id: 'q', kind: 'question', title: 'Какую версию?', detail: null,
    status: 'pending', effect: null, decisions: [], undoable: false, late: true, answer: null, questions: [{ id: 'q', prompt: 'Какую версию?', options: [{ value: '0', label: 'Первую', description: null }], multiSelect: false, allowFreeText: true, required: true }] }] }
  await open()
  await changed()
  expect(screen.getByRole('button', { name: /Первую/u })).toBeTruthy()
})

it('keeps reading whole lists from a server without a cursor', async () => {
  answer = () => ({ interactions: [card('a', 'Энтропия')] })
  await open()
  await changed()
  expect(asked).toEqual([undefined, undefined])
  expect((await steps()).join()).toContain('Энтропия')
})
