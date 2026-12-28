import { act, fireEvent } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { count, field, h, makeChat, question, Resize, shell, sleep } from './harness'
import Chats from '../chats/index'
import { go } from '../shared/state'
import { invalidate } from '../shared/network'

let n = 0
async function open(turns = 2, state = 'idle') {
  h.calls.length = 0
  h.queue = []
  h.sources = null
  h.chat = makeChat(turns, state)
  h.chat.id = 'chat' + ++n
  go('chats', { c: h.chat.id })
  const view = shell()
  view.rerender(<Chats/>)
  await sleep(400)
  expect(field()).toBeTruthy()
  return view
}
const type = async (text: string) => { fireEvent.change(field(), { target: { value: text, selectionStart: text.length } }) }
const enter = async () => { fireEvent.keyDown(field(), { key: 'Enter' }); await sleep(300) }
beforeEach(async () => { document.body.innerHTML = ''; invalidate('') })

it('MENTION: Enter отправляет сообщение, когда по «@слово» ничего не найдено', async () => {
  await open()
  await type('спроси у @petrov когда релиз')
  await sleep(250)
  await enter()
  expect(count('bbChat', 'send')).toBe(1)
})

const close = () => document.querySelector<HTMLButtonElement>('[aria-label="Close this message"]')
it('NOTICE: после закрытия предупреждения повторная отправка объясняет отказ', async () => {
  await open()
  h.mentions.materials = [{ id: 'mat-1', title: 'Лекция' }]
  await type('@Лек')
  await sleep(250)
  fireEvent.keyDown(field(), { key: 'Enter' })
  await sleep(100)
  h.sources = input => ({ sources: input.mentions.map((_, index) => ({ kind: 'mention', index, state: 'unavailable', reason: 'BB_ATTACHMENT_UNAVAILABLE' })) })
  await type(field().value + 'что тут')
  await sleep(500)
  expect(close()).toBeTruthy()
  fireEvent.click(close()!)
  await enter()
  const visible = [...document.querySelectorAll('[role=alert],.toast')].map(e => e.textContent)
  expect(visible.join('')).toContain('No longer in your library')
})

it('PREVIEW: набор вопроса рядом с упоминанием не проверяет источники на каждой паузе', async () => {
  await open()
  h.mentions.materials = [{ id: 'mat-1', title: 'Лекция' }]
  await type('@Лек')
  await sleep(250)
  fireEvent.keyDown(field(), { key: 'Enter' })
  await sleep(400)
  const before = count('bbChat', 'previewSources')
  const base = field().value
  const words = ['что ', 'там ', 'про ', 'кеш ', 'и ', 'почему ', 'он ', 'пропадает ']
  let text = base
  for (const w of words) { text += w; await type(text); await sleep(300) }
  const extra = count('bbChat', 'previewSources') - before
  expect(extra).toBe(0)
})

it('DRAFT: набор пишет черновик на диск пачками и ничего не теряет', async () => {
  await open()
  const saved = h.drafts
  saved.length = 0
  let text = ''
  for (const ch of 'привет как дела друг') { text += ch; await type(text); await sleep(5) }
  expect(saved.length).toBeLessThanOrEqual(3)
  await sleep(700)
  expect(saved.at(-1)).toContain('привет как дела друг')
  // Уход из окна не ждёт паузы.
  const before = saved.length
  await type(text + '!')
  act(() => { window.dispatchEvent(new Event('pagehide')) })
  expect(saved.length).toBe(before + 1)
  expect(saved.at(-1)).toContain('друг!')
})

it('RETRY: предупреждение о сбое доставки не висит над другим вопросом', async () => {
  await open()
  h.failSend = true
  await type('первый вопрос')
  await enter()
  expect(document.body.textContent).toContain('Delivery was not confirmed')
  h.failSend = false
  await type('совсем другой вопрос')
  await sleep(50)
  expect(document.body.textContent).not.toContain('Delivery was not confirmed')
})

it('QUEUE: очередь перечитывается, когда агент взял из неё сообщение', async () => {
  await open(1, 'answering')
  h.queue = [{ id: 'qq', text: 'второй вопрос' }]
  act(() => invalidate('chats:queue:' + h.chat.id))
  await sleep(100)
  expect(document.querySelector('.qu')?.textContent).toContain('второй вопрос')
  // BB забрал сообщение из очереди: ход сменился без простоя, приходит событие наблюдения.
  h.queue = []
  h.chat.messages.push(question('q9', 9, 'второй вопрос'))
  h.chat.cursor = 2
  act(() => h.listeners.forEach(fn => fn(h.chat.id, undefined, ['state', 'steps'])))
  await sleep(1000)
  expect(document.querySelector('.qu')).toBeNull()
})

const resize = () => { act(() => { Resize.all.forEach(o => { o.cb([]) }) }) }
it('FIND: после закрытия поиска лента снова идёт за ответом', async () => {
  await open(3)
  const sc = document.querySelector<HTMLElement>('.ch-scroll')!
  let height = 1000
  Object.defineProperty(sc, 'scrollHeight', { configurable: true, get: () => height })
  Object.defineProperty(sc, 'clientHeight', { configurable: true, get: () => 400 })
  sc.scrollTop = 600
  resize()
  expect(sc.scrollTop).toBe(1000)
  sc.scrollTop = 600
  fireEvent.keyDown(document, { code: 'KeyF', key: 'f', metaKey: true })
  await sleep(150)
  fireEvent.click(document.querySelector('[aria-label="Close find"]')!)
  await sleep(50)
  height = 1600
  resize()
  expect(sc.scrollTop).toBe(1600)
})

it('MENU: меню чата получает фокус при открытии с клавиатуры', async () => {
  await open()
  const more = document.querySelector<HTMLButtonElement>('.ch-head [aria-label="More"]')!
  more.focus()
  fireEvent.click(more)
  await sleep(50)
  const menu = document.querySelector('[role=menu][aria-label="Chat actions"]')!
  expect(menu.contains(document.activeElement)).toBe(true)
})

it('FOCUS PANEL: панель Focus получает фокус при открытии', async () => {
  await open()
  const b = document.querySelector<HTMLButtonElement>('[data-act=focus]')!
  b.focus()
  fireEvent.click(b)
  await sleep(100)
  const panel = document.querySelector('.fpw')!
  expect(panel.contains(document.activeElement)).toBe(true)
})

it('LONG: поле не обрезает длинную вставку молча', async () => {
  await open()
  expect(field().maxLength).toBe(-1)
  const long = 'я'.repeat(100_001)
  await type(long)
  expect(field().value.length).toBe(100_001)
  await enter()
  expect(count('bbChat', 'send')).toBe(0)
  expect(document.body.textContent).toContain('Use up to 100,000 characters')
  expect(field().value.length).toBe(100_001)
})

it('MENU KEYS: по меню чата можно ходить стрелками, Escape возвращает фокус', async () => {
  await open()
  const more = document.querySelector<HTMLButtonElement>('.ch-head [aria-label="More"]')!
  more.focus()
  fireEvent.click(more)
  await sleep(50)
  const menu = document.querySelector<HTMLElement>('[role=menu][aria-label="Chat actions"]')!
  const items = [...menu.querySelectorAll<HTMLElement>('button:not([disabled])')]
  expect(items.length).toBeGreaterThan(1)
  expect(document.activeElement).toBe(items[0])
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
  expect(document.activeElement).toBe(items[1])
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
  expect(document.activeElement).toBe(items.at(-1))
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  await sleep(50)
  expect(document.querySelector('[role=menu][aria-label="Chat actions"]')).toBeNull()
  expect(document.activeElement).toBe(more)
})

it('SELECT: выделение с клавиатуры открывает те же действия', async () => {
  await open()
  const rect = vi.fn(() => ({ left: 10, right: 60, top: 100, bottom: 120, width: 50, height: 20, x: 10, y: 100, toJSON() {} }))
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: rect })
  const text = document.querySelector('.msg--asst[data-message-id="a0"] .kb-md')!
  const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT)
  const node = walker.nextNode()!
  const selection = window.getSelection()!
  selection.setBaseAndExtent(node, 0, node, node.textContent!.length)
  act(() => { document.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', shiftKey: true, bubbles: true })) })
  await sleep(400)
  expect(document.querySelector('.selpop')).toBeTruthy()
  selection.removeAllRanges()
  act(() => { document.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true })) })
  await sleep(400)
  expect(document.querySelector('.selpop')).toBeNull()
})
