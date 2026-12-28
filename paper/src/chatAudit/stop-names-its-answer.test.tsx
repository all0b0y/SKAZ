import {act, render} from '@testing-library/react'
import {beforeEach, expect, it, vi} from 'vitest'
import type {BbChatRequest, BbChatResponse} from '../types'
import type {Conversation} from '../chats/model'
import Chats from '../chats/index'
import { fake } from './fakes'

const mock = vi.hoisted(() => ({
  send: vi.fn<(op: BbChatRequest) => Promise<BbChatResponse>>(),
  last: undefined as {onStop: () => void} | undefined, response: undefined as Conversation | undefined,
}))
vi.mock('../core', () => ({
  api: {bbChat: mock.send}, get: vi.fn(), go: vi.fn(), invalidate: vi.fn(), report: vi.fn(),
  useRoute: () => ({p: {c: 'chat'}}), useIncrementalData: () => ({data: mock.response, error: null, reload: vi.fn()}),
  Icon: () => null, notifyResult: vi.fn(), mark: vi.fn(), toast: vi.fn(),
}))
vi.mock('../shared/visibility', () => ({isPageHidden: () => true}))
vi.mock('../chats/activity', () => ({useTurnHandoff: () => false}))
vi.mock('../chats/stream', () => ({LiveText: class {begin() {} freeze() {} reset() {}}}))
vi.mock('../chats/catalog', () => ({default: () => null}))
vi.mock('../chats/turn', () => ({PendingTurn: () => null}))
vi.mock('../composer', () => ({default: (props: {onStop: () => void}) => {mock.last = props; return null}}))
vi.mock('../chats/thread', () => ({default: (props: {onStop: () => void}) => {mock.last = props; return null}}))
vi.stubGlobal('ResizeObserver', class {observe() {} disconnect() {}})

function answering(tail: any): Conversation {
  return fake({source: 'bb', kind: 'snapshot', older: null, archived: false, chat: {
    id: 'chat', title: 'Topic', engine: 'codex', model: null, effort: null, created_at: '', updated_at: '',
    state: 'answering', pinned: false, unread: false, recording_material_id: null, folder_ids: [], last_preview: '', cursor: 1,
    messages: [{id: 'm1', role: 'assistant', created_at: '', engine: 'codex', model: null, seq: 2, state: 'streaming',
      failure: null, parts: [], input: null, saved_page_id: null, ...tail}],
  }})
}
beforeEach(() => { mock.send.mockReset(); mock.send.mockResolvedValue({kind: 'done'}); mock.last = undefined })

it.each([
  ['the answer being written', {bbAssistant: {turnId: 't1', fragments: [], requestId: 'running'}}],
  ['the question the agent has just taken', {role: 'user', state: 'done', bbRequestId: 'running'}],
])('names %s when the user presses Stop', async (_name, tail) => {
  mock.response = answering(tail)
  render(<Chats/>)
  await act(async () => { mock.last!.onStop() })
  expect(mock.send.mock.calls).toEqual([[{op: 'stop', chatId: 'chat', requestId: 'running'}]])
})

it('does not name an answer that has already ended', async () => {
  mock.response = answering({state: 'done', bbAssistant: {turnId: 't1', fragments: [], requestId: 'old'}})
  render(<Chats/>)
  await act(async () => { mock.last!.onStop() })
  expect(mock.send.mock.calls).toEqual([[{op: 'stop', chatId: 'chat'}]])
})
