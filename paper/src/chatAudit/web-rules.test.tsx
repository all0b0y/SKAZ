// Правила веб-поиска на карточке и под ответом, кнопка «Search everywhere once».
import { act, fireEvent, screen, within } from '@testing-library/react'
import { beforeEach, expect, it } from 'vitest'
import { bridge, h, makeChat, shell, sleep } from './harness'
import Chats from '../chats/index'
import { go } from '../shared/state'
import { invalidate } from '../shared/network'
import { fake } from './fakes'

const rules = { never: ['pinterest.com'], only: ['arxiv.org', 'nature.com'], prefer: [], origin: 'chat', everywhere_once: false, only_empty: false }
const link = (n: number) => ({ title: 'Page ' + n, url: 'https://arxiv.org/' + n, site: 'arxiv.org' })
const search = (webSearch: any, more: any = {}) => fake<object>({ id: 'web-1', kind: 'web_search', title: 'Search the web', detail: 'entropy', requestId: 'r1',
  webSearch: { query: 'entropy', engine: 'codex', searcher: null, science: false, browser: false, links: [], ...webSearch },
  auto: false, status: 'allowed', effect: 'applied', decisions: [], undoable: false, ...more })
const { request } = bridge
let posted: Array<string> = []
let fail = false
let n = 0
async function open(interactions: Array<object>, state = 'idle') {
  h.calls.length = 0
  h.chat = makeChat(2, state); h.chat.id = 'rules' + ++n
  Object.assign(h.chat.messages.at(-2)!, { bbRequestId: 'r1' })
  h.interactions = interactions
  go('chats', { c: h.chat.id })
  const view = shell()
  view.rerender(<Chats/>)
  await sleep(500)
}
const page = () => document.body.textContent
const once = () => screen.queryByRole('button', { name: /search everywhere once/iu })
beforeEach(() => {
  document.body.innerHTML = ''; invalidate(''); posted = []; fail = false
  bridge.request = async a => {
    if (!a.path.endsWith('/everywhere-once')) { return request(a) }
    posted.push(a.method + ' ' + a.path)
    return fail ? { ok: false, status: 409, detail: 'Select at least one allowed site.' } : { ok: true, data: {} }
  }
})

it('says on the card which rules will hold, and whose they are', async () => {
  await open([search({ rules: { ...rules, only: ['a.org', 'b.org', 'c.org', 'd.org', 'e.org'], origin: 'settings' } }, { status: 'pending', effect: null, decisions: ['allow', 'allow_chat', 'deny'] })], 'answering')
  const card = screen.getByRole('group')
  expect(card.textContent).toMatch(/only.*a\.org/iu)
  expect(card.textContent).toMatch(/never.*pinterest\.com/iu)
  expect(card.textContent).toMatch(/settings/iu)
  expect(card.textContent).not.toMatch(/this chat’s rules/iu)
  const more = within(card).getByRole('button', { name: /2 more/iu })
  await act(async () => { fireEvent.click(more) })
  await sleep(50)
  expect(page()).toContain('e.org')
})

it('has no line about rules when there are none', async () => {
  await open([search({}, { status: 'pending', effect: null, decisions: ['allow', 'deny'] })], 'answering')
  expect(screen.getByRole('group').textContent).not.toMatch(/never:|only:|prefer:/iu)
})

it('counts what the rules hid and names the sites on request', async () => {
  await open([search({ rules: { ...rules, only: [] }, links: [link(1)], hidden: [{ site: 'pinterest.com', count: 3 }, { site: 'medium.com', count: 1 }] })])
  const button = screen.getByRole('button', { name: /4 hidden by your rules/iu })
  expect(page()).not.toContain('medium.com')
  await act(async () => { fireEvent.click(button) })
  await sleep(50)
  expect(page()).toContain('medium.com')
  expect(page()).toMatch(/pinterest\.com\D*3/u)
  expect(once()).toBeNull()
})

it.each([
  ['nothing was found', search({ rules, hidden: [{ site: 'medium.com', count: 9 }] })],
  ['the rules refused the search', search({ rules }, { status: 'denied', auto: true, effect: null })],
])('offers to search everywhere once when %s', async (_name, row) => {
  await open([row])
  expect(once()).toBeTruthy()
  await act(async () => { fireEvent.click(once()!) })
  await sleep(100)
  expect(posted).toEqual(['POST /kb/chats/' + h.chat.id + '/search-rules/everywhere-once'])
  expect(once()).toBeNull()
  expect(page()).toMatch(/next search/iu)
})

it('keeps the button and says why when it did not work', async () => {
  fail = true
  await open([search({ rules })])
  await act(async () => { fireEvent.click(once()!) })
  await sleep(200)
  expect(once()).toBeTruthy()
  expect(page()).toContain('Select at least one allowed site.')
})

it.each([
  ['links were found', search({ rules, links: [link(1)] })], ['there is no list of sites', search({ rules: { ...rules, only: [] } })],
  ['the person refused', search({ rules }, { status: 'denied', auto: false, effect: null })],
  ['the search failed', search({ rules }, { effect: 'failed' })], ['it was already lifted', search({ rules: { ...rules, only: [], everywhere_once: true } })],
])('does not offer it when %s', async (_name, row) => {
  await open([row])
  expect(once()).toBeNull()
})

it('asks to add a site when the list is on and empty', async () => {
  await open([search({ rules: { ...rules, only: [], only_empty: true } }, { status: 'denied', auto: true, effect: null })])
  expect(once()).toBeNull()
  expect(page()).toMatch(/add a site/iu)
})

it('offers it only under the last answer', async () => {
  await open([search({ rules }, { requestId: 'r0' })])
  Object.assign(h.chat.messages.at(-2)!, { bbRequestId: 'r1' })
  h.chat.messages[0]!.bbRequestId = 'r0'
  h.chat.cursor = 9
  act(() => h.listeners.forEach(fn => fn(h.chat.id, undefined, ['steps'])))
  await sleep(300)
  expect(once()).toBeNull()
})
