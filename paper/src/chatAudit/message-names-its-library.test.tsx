import {act, render} from '@testing-library/react'
import {afterEach, beforeEach, expect, it, vi} from 'vitest'
import type {BbChatRequest, BbChatResponse} from '../types'
import type {Conversation, Draft} from '../chats/model'
import Chats from '../chats/index'
import {setOpenLibrary} from '../shared/library'
import { fake } from './fakes'

const mock = vi.hoisted(() => ({
  send: vi.fn<(op: BbChatRequest) => Promise<BbChatResponse>>(),
  last: undefined as {onSend: (draft: Draft) => Promise<void>} | undefined, watch: vi.fn(async () => undefined), response: undefined as Conversation | undefined,
}))
vi.mock('../core', () => ({
  api: {bbChat: mock.send, bbWatch: mock.watch, onBbChanged: () => () => undefined}, get: vi.fn(), go: vi.fn(), invalidate: vi.fn(), report: vi.fn(),
  useRoute: () => ({p: {c: 'chat'}}), useIncrementalData: () => ({data: mock.response, error: null, reload: vi.fn()}),
  Icon: () => null, notifyResult: vi.fn(), mark: vi.fn(), toast: vi.fn(),
}))
vi.mock('../shared/visibility', () => ({isPageHidden: () => true}))
vi.mock('../chats/activity', () => ({useTurnHandoff: () => false}))
vi.mock('../chats/stream', () => ({LiveText: class {begin() {} freeze() {} reset() {}}}))
vi.mock('../chats/catalog', () => ({default: () => null}))
vi.mock('../chats/turn', () => ({PendingTurn: () => null}))
vi.mock('../composer', () => ({default: (props: {onSend: (draft: Draft) => Promise<void>}) => {mock.last = props; return null}}))
vi.mock('../chats/thread', () => ({default: (props: {onSend: (draft: Draft) => Promise<void>}) => {mock.last = props; return null}}))
vi.stubGlobal('ResizeObserver', class {observe() {} disconnect() {}})

const draft: Draft = {input: {text: 'Hello', mentions: [], attachments: [], quotes: []}, context: {}, startedAt: 22}
beforeEach(() => {
  mock.send.mockReset(); mock.watch.mockClear(); mock.last = undefined
  mock.send.mockImplementation(async op => op.op === 'send' ? {kind: 'sent', delivery: 'sent', chatId: 'chat', requestId: op.requestId} : {kind: 'done'})
  mock.response = fake({source: 'bb', kind: 'snapshot', older: null, archived: false, chat: {
    id: 'chat', title: 'Topic', engine: 'codex', model: null, effort: null, created_at: '', updated_at: '', state: 'idle', pinned: false,
    unread: false, recording_material_id: null, folder_ids: [], last_preview: '', cursor: 41, messages: [],
  }})
})
afterEach(() => { setOpenLibrary(null) })

it('sends a message together with the library the user is looking at', async () => {
  setOpenLibrary('lib-1')
  render(<Chats/>)
  await act(async () => { await mock.last!.onSend(draft) })
  expect(mock.send.mock.calls[0]![0]).toMatchObject({op: 'send', libraryId: 'lib-1'})
})

it('sends no library when none is known yet', async () => {
  render(<Chats/>)
  await act(async () => { await mock.last!.onSend(draft) })
  expect(mock.send.mock.calls[0]![0]).not.toHaveProperty('libraryId')
})

it('tells the watch which part of the chat is already on screen', async () => {
  render(<Chats/>)
  await act(async () => undefined)
  expect(mock.watch).toHaveBeenCalledWith('chat', 41)
})
