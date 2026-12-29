// Мелкие надписи окна: источник вне Focus, лишние картинки, чей вход отказал, когда память попробует снова, меню «/».
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { bridge, count, field, h, makeChat, shell, sleep } from './harness'
import type { Chat, Row } from './harness'
import Chats from '../chats/index'
import { Accounts } from '../settings/AccountsPanel'
import { Memory } from '../settings/Memory'
import { toolSetup } from '../composer/ToolSetup'
import { usePicker } from '../composer/Picker'
import { go } from '../shared/state'
import { invalidate } from '../shared/network'
import { fake } from './fakes'

const { bbCapability: capability, bbProvider: provider, request } = bridge
const data = new Map<string, unknown>()
let n = 0
async function open(change: (chat: Chat) => void = () => {}) {
  h.calls.length = 0; h.interactions = []
  h.chat = makeChat(1); h.chat.id = 'small' + ++n
  change(h.chat)
  go('chats', { c: h.chat.id })
  const view = shell()
  view.rerender(<Chats/>)
  await sleep(500)
}
beforeEach(() => {
  document.body.innerHTML = ''; invalidate(''); data.clear(); h.sources = null
  bridge.request = async a => {
    if (!data.has(a.path)) { return request(a) }
    h.calls.push({ kind: 'http', op: a.method + ' ' + a.path, arg: a })
    return { ok: true, data: data.get(a.path) }
  }
})
afterEach(() => { cleanup(); bridge.bbProvider = provider; bridge.bbCapability = capability })

const said = (chat: Chat): Row => chat.messages[1]!
const cite = (extra: any) => ({ type: 'cite', citation: { material_id: 'mat-x', seg: 4, available: false, material_title: null, start_ms: null, end_ms: null, page: null,
  quote: null, index: null, deleted_at: null, created_at: null, year: null, by: null, site: null, ...extra } })

it('says that a source is outside the focus, in the text and in the list', async () => {
  await open(chat => { said(chat).parts = [{ type: 'text', text: 'Энтропия растёт' }, cite({ quote_status: 'out_of_focus' }), { type: 'text', text: '.' }] })
  const chip = document.querySelector<HTMLElement>('.kb-cite')!
  expect(chip.textContent).toContain('1')
  expect((chip.title || chip.getAttribute('aria-label')) ?? '').toMatch(/outside this chat.s focus/iu)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /1 source/iu })) })
  const list = document.querySelector('.s54-l')!.textContent
  expect(list).toMatch(/outside this chat.s focus/iu)
  expect(list).not.toMatch(/source unavailable/iu)
  await act(async () => { fireEvent.click(chip) })
  expect(location.href + document.body.innerHTML).not.toMatch(/reader[^<]*mat-x/u)
})

it('still calls a deleted source unavailable', async () => {
  await open(chat => { said(chat).parts = [{ type: 'text', text: 'Энтропия растёт' }, cite({ quote_status: 'unavailable' }), { type: 'text', text: '.' }] })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /1 source/iu })) })
  expect(document.querySelector('.s54-l')!.textContent).toMatch(/source unavailable/iu)
})

async function mention() {
  h.mentions.materials = [{ id: 'mat-1', title: 'Скан' }]
  fireEvent.change(field(), { target: { value: '@Ска', selectionStart: 4 } })
  await sleep(250)
  fireEvent.keyDown(field(), { key: 'Enter' })
  await sleep(500)
}
it.each([[3, /3 will not be sent/iu], [0, null]])('says how many pictures do not fit (%s) and lets the message go', async (over, words) => {
  await open()
  h.sources = input => ({ sources: input.mentions.map((_, index) => ({ kind: 'mention', index, state: 'included' })), pictures_over_limit: over })
  await mention()
  if (words) { expect(document.body.textContent).toMatch(/20 pictures/u); expect(document.body.textContent).toMatch(words) }
  else { expect(document.body.textContent).not.toMatch(/20 pictures/u) }
  fireEvent.keyDown(field(), { key: 'Enter' })
  await sleep(400)
  expect(count('bbChat', 'send')).toBe(1)
})

const account = (more: any) => fake<object>({ id: 'acc-1', provider: 'chatgpt', label: 'ChatGPT', kind: 'signin', base_url: null, key_last4: null, state: 'ok', checked_at: '2026-12-27T09:00:00Z', ...more })
const list = (row: any) => ({ accounts: [row], agents: { codex: ['acc-1'], opencode: ['acc-1'], hermes: [] }, problems: {},
  providers: [{ id: 'chatgpt', label: 'ChatGPT', kind: 'signin', base_url: null, agents: ['codex', 'opencode', 'hermes'] }] })
function Choice({ engine }: { engine: 'codex' | 'opencode' }) {
  const choice = usePicker(fake({ ...makeChat(1), id: 'pick-' + engine, engine, model: 'openai/gpt' }), true)
  return <output aria-label={engine}>{String(choice.refused)}</output>
}
it.each([
  ['the agent whose sign-in works keeps its models', { state: 'ok', agent_states: { codex: 'ok', opencode: 'refused' } }, 'false', 'true'],
  ['one agent never checked follows the common state', { state: 'refused', agent_states: { codex: 'ok' } }, 'false', 'true'],
  ['an account of an older server is read as before', { state: 'refused' }, 'true', 'true'],
])('%s', async (_name, row, codex, opencode) => {
  data.set('/kb/accounts', list(account(row)))
  bridge.bbProvider = async r => r.action === 'statuses'
    ? { ok: true, action: r.action, providers: ['codex', 'acp-opencode'].map(id => ({ id, enabled: true, health: 'ready', version: '1' })) }
    : { ok: true, action: r.action, models: [{ id: 'openai/gpt', displayName: 'GPT', reasoning: ['low'], defaultReasoning: 'low', isDefault: true, routeProviderId: 'openai' }] }
  render(<><Choice engine="codex"/><Choice engine="opencode"/></>)
  await sleep(300)
  expect([screen.getByLabelText('codex').textContent, screen.getByLabelText('opencode').textContent]).toEqual([codex, opencode])
})

it('names the agent that needs to sign in again', async () => {
  render(<Accounts data={fake(list(account({ state: 'ok', agent_states: { codex: 'ok', opencode: 'refused' } })))} catalog={fake({ agents: [], bb: [], loading: false, statuses: {} })}
    target={fake(undefined)} open={() => {}} models={() => {}}/>)
  await sleep(100)
  const row = document.querySelector('.p54-r')!.textContent
  expect(row).toMatch(/OpenCode/u)
  expect(row).toMatch(/sign in again/iu)
  expect(row).not.toMatch(/Codex[^.·]*sign in again/iu)
})

const memory = { enabled: true, facts: [], episodes: 4, waiting: 2, problem: 'The model did not answer.', nights: [], agent: null }
it('says when the memory will try again', async () => {
  const next = new Date(Date.now() + 25 * 60_000)
  data.set('/kb/memory', { ...memory, next_try_at: next.toISOString() })
  render(<Memory/>)
  await sleep(200)
  const status = screen.getAllByRole('status').map(row => row.textContent).join(' ')
  expect(status).toContain('The model did not answer.')
  expect(status).toContain(next.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }))
  expect(status).not.toMatch(/within an hour/iu)
})
it('keeps the old words without the time', async () => {
  data.set('/kb/memory', { ...memory, next_try_at: null })
  render(<Memory/>)
  await sleep(200)
  expect(screen.getAllByRole('status').map(row => row.textContent).join(' ')).toMatch(/within an hour/iu)
})

it('opens the «/» menu without reading the settings of all tools', async () => {
  bridge.bbCapability = async r => r.op === 'skills.list'
    ? { kind: 'skills', skills: [{ id: 's', name: 'summary', description: 'Краткий вывод', scope: 'provider-user', providers: ['codex'], enabled: null, command: '/summary' }] } : capability(r)
  await open()
  h.calls.length = 0
  fireEvent.change(field(), { target: { value: '/', selectionStart: 1 } })
  await sleep(400)
  expect(document.querySelector('[data-cmd="/summary"]')).toBeTruthy()
  expect(document.querySelector('[data-cmd="/compact"], [data-cmd="/find"], [data-act="slash-pick"]')).toBeTruthy()
  expect(count('http', 'GET /kb/settings/tools')).toBe(0)
})

it('offers to add or change a tool only when that is asked', () => {
  const none = ['Add a section about skills to my notes', 'Добавь в конспект раздел про навыки', 'Удали абзац про MCP', 'Remove the paragraph on MCP servers', 'Install guide for MCP: summarise it',
    'Подключи к плану занятий тему «навыки презентации»', 'Добавь слово MCP в карточки', 'Enable me to understand what skills are',
    'Хочу добавить в конспект раздел про навыки', 'Можешь удалить абзац про MCP?', 'Помоги установить, какие навыки нужны аналитику', 'I want to add a section about skills']
  expect(none.map(text => [text, toolSetup(text)])).toEqual(none.map(text => [text, null]))
  const asked: Array<[string, string]> = [['Install the skill from https://example.com/SKILL.md', 'Add skill'], ['Установи навык с GitHub', 'Add skill'], ['Подключи MCP Notion', 'Add MCP'],
    ['Add an MCP connection for Zotero', 'Add MCP'], ['Отключи MCP', 'Connections'], ['Выключи humanizer', 'Humanizer settings'], ['Удали навык exam-planner', 'Installed skills'], ['Пожалуйста, добавь скилл для презентаций', 'Add skill'],
    ['Можешь установить навык с GitHub?', 'Add skill'], ['Можете, пожалуйста, подключить MCP Zotero?', 'Add MCP'], ['Не мог бы ты добавить скилл для презентаций?', 'Add skill'], ['Можешь отключить MCP?', 'Connections'],
    ['Помоги установить навык exam-planner', 'Add skill'], ['Хочу подключить MCP Notion', 'Add MCP'], ['I want to add an MCP connection for Zotero', 'Add MCP'], ['Help me install a skill for slides', 'Add skill']]
  expect(asked.map(([text]) => [text, toolSetup(text)?.label])).toEqual(asked)
})
