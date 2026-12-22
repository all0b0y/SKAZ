import { fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { go, invalidate, report, toast, useData, useIncrementalData } from '../core'
import type { BbProductInteraction, BbWikiCard } from '../types'
import { useDecisions } from './decisions'
import { capability } from './model'
import type { Turn } from './model'
import { productsByTurn, UNASSIGNED_TURN, useChangeNotice } from './undo'
import { TurnView } from './turn'

vi.mock('../core', () => ({
  useData: vi.fn(), useIncrementalData: vi.fn(), Icon: () => null, mark: vi.fn(), invalidate: vi.fn(), toast: vi.fn(), report: vi.fn(), go: vi.fn(),
}))
vi.mock('./model', () => ({ capability: vi.fn(), engineNames: { codex: 'Codex' } }))
vi.mock('./SaveAnswer', () => ({ AnswerFooter: () => null }))
vi.mock('./question', () => ({ ClosedQuestion: () => null }))
vi.mock('./dialogs', () => ({ linkTo: vi.fn() }))
vi.mock('./answer', () => ({
  Answer: () => null,
  WebLinks: ({ title, links }: { title: string; links: Array<{ url: string }> }) =>
    <div data-testid="weblinks">{title}:{links.length}</div>,
  AnswerSources: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

afterEach(() => vi.resetAllMocks())

function historyTurn(id: string, origin?: string): Turn {
  return { id, answers: [{
    id: 'assistant-' + id, seq: 1, role: 'assistant', engine: 'codex', state: 'done', model: null,
    failure: null, saved_page_id: null, input: null, created_at: '2026-01-01T00:00:00.000Z',
    bbOriginChatId: origin,
    parts: [{ type: 'permission', id: 'record-edit', kind: 'edit', engine: 'codex', page_id: 'page',
      title: 'Question', status: 'allowed', auto: false, reason: null, changes: [],
      summary: { added: 0, changed: 0, removed: 1, user_notes_untouched: true } }],
  }], question: {
    id, seq: 0, role: 'user', engine: 'codex', state: 'done', model: null,
    failure: null, saved_page_id: null, input: null, created_at: '2026-01-01T00:00:00.000Z',
    bbOriginChatId: origin, bbRequestId: 'same-receipt', parts: [],
  } }
}

it('scopes reused permission and receipt IDs to their original chat, even before that page arrives', () => {
  const active = historyTurn('q-current')
  const earlier = historyTurn('q-history', 'prior')
  const records = [change('edit'), { ...change('me'), requestId: 'same-receipt' }]
  const prior = records.map(item => ({ ...item, originChatId: 'prior', undoable: false }))
  const partial = productsByTurn([active], [...prior, ...records])
  expect(partial.get(UNASSIGNED_TURN)).toEqual(prior)
  expect(partial.get(active.id)).toEqual(records)
  const rows = productsByTurn([earlier, active], [...prior, ...records])
  expect(rows.get(earlier.id)).toEqual(prior)
  expect(rows.get(active.id)).toEqual(records)
})

type Action = BbWikiCard['action'] | 'me'
function change(action: Action): BbProductInteraction {
  return {
    id: 'record-' + action, kind: action === 'me' ? 'me_edit' : 'wiki_edit',
    wiki: action === 'me' ? undefined : { action, newTitle: null, linkingPages: 1, changes: [], more: 0 },
    status: 'allowed', effect: 'applied', title: 'Seminar', detail: null, undoable: true, decisions: [],
  }
}

function view(product: Array<BbProductInteraction>, writable = true) {
  return <TurnView index={0} last chatId="chat" engine="codex" writable={writable}
    turn={{ id: 'turn', answers: [] }} decisions={{ native: [], resolved: [], product }} />
}

it.each<Action>(['delete', 'edit', 'create', 'rename', 'me'])('undoes %s by record id in the work history', async action => {
  const item = change(action)
  vi.mocked(capability).mockResolvedValue({ kind: 'ok' })
  const { rerender } = render(view([item]))
  fireEvent.click(screen.getByRole('button', { name: /Work/ }))
  const row = within(screen.getByRole('listitem'))
  const undo = row.getByRole('button', { name: 'Undo' })
  fireEvent.click(undo)
  await waitFor(() => expect(capability).toHaveBeenCalledWith({
    op: 'product.undo', chatId: 'chat', interactionId: item.id,
  }))
  expect(invalidate).toHaveBeenCalledWith('chats')
  expect(invalidate).toHaveBeenCalledWith(action === 'me' ? 'settings:me' : 'wiki')
  rerender(view([{ ...item, kind: action === 'me' ? 'me_edit' : 'wiki_edit', status: 'undone', undoable: false }]))
  expect(row.getByText('Undone')).toBeTruthy()
  expect(row.queryByRole('button', { name: 'Undo' })).toBeNull()
  expect(report).not.toHaveBeenCalled()
  expect(toast).toHaveBeenCalledWith('Undone', 'ok')
})

it('reports a conflict without changing the row or replaying the action for a similarly named page', async () => {
  const reason = new Error('This page has changed.')
  vi.mocked(capability).mockRejectedValue(reason)
  render(view([change('edit'), change('delete')]))
  fireEvent.click(screen.getByRole('button', { name: /Work/ }))
  const undo = screen.getAllByRole('button', { name: 'Undo' })[1]!
  fireEvent.click(undo)
  await waitFor(() => expect(report).toHaveBeenCalledWith(reason))
  expect(capability).toHaveBeenCalledExactlyOnceWith({ op: 'product.undo', chatId: 'chat', interactionId: 'record-delete' })
  expect(screen.queryByText('Undone')).toBeNull()
  expect(undo.hasAttribute('disabled')).toBe(false)
  expect(invalidate).not.toHaveBeenCalled()
})

it('limits Undo to applied, reversible changes in writable chats', () => {
  const { rerender } = render(view([{ ...change('delete'), undoable: false }, { ...change('edit'), effect: 'failed' }]))
  fireEvent.click(screen.getByRole('button', { name: /Work/ }))
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
  rerender(view([change('me')], false))
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
})

function product(...interactions: Array<BbProductInteraction>) {
  vi.mocked(useData).mockReturnValue({ data: {kind: 'product', interactions}, error: null, loading: false, reload: vi.fn() })
}

it('offers a quick Undo on application only, skipping history, refetches and other chats', async () => {
  const item = change('delete')
  vi.mocked(capability).mockResolvedValue({kind:'ok'})
  vi.mocked(useIncrementalData).mockReturnValue({ data: undefined, error: null, loading: false, reload: vi.fn() })
  product(change('me'))
  const { rerender } = renderHook(useDecisions, { initialProps: 'chat' })
  product({...item, effect: 'pending', undoable: false}, change('me'))
  rerender('chat')
  expect(toast).not.toHaveBeenCalled()
  product(item, change('me'))
  rerender('chat')
  expect(toast).toHaveBeenCalledWith('Page deleted', 'ok', expect.objectContaining({label: 'Undo'}))
  product(item, change('me'))
  rerender('chat')
  await vi.mocked(toast).mock.calls[0]?.[2]?.onClick()
  expect(capability).toHaveBeenCalledWith({op:'product.undo', chatId:'chat', interactionId:item.id})
  product(change('rename'))
  rerender('another')
  expect(toast).toHaveBeenCalledTimes(2)
  expect(toast).toHaveBeenLastCalledWith('Undone', 'ok')
})

it('attaches the change to its permission row by exact ID and reflects the authoritative undone status', async () => {
  const item = change('delete')
  vi.mocked(capability).mockResolvedValue({kind:'ok'})
  const original: Turn = {id: 'turn', answers: [{
      id: 'assistant', seq: 1, role: 'assistant', engine: 'codex', state: 'done', model: null,
      failure: null, saved_page_id: null, input: null, created_at: '2026-01-01T00:00:00.000Z',
      parts: [{ type: 'permission', id: item.id, kind: 'delete', engine: 'codex', page_id: 'page',
        title: item.title, status: 'allowed', auto: false, reason: null, changes: [],
        summary: { added: 0, removed: 1, changed: 0, user_notes_untouched: true } }],
    }]}
  const later = {id: 'later', answers: []}
  const turn = (record: BbProductInteraction, last: boolean) => {
    const rows = productsByTurn(last ? [original] : [original, later], last ? [record] : [record, change('edit')])
    if (!last) {expect(rows.has(later.id)).toBe(false); expect(rows.get(UNASSIGNED_TURN)).toEqual([change('edit')])}
    return <TurnView index={0} last={last} chatId="chat" engine="codex" writable turn={original}
      decisions={{ native: [], resolved: [], product: rows.get(original.id) ?? [] }}/>
  }
  const {rerender} = render(turn(item, true))
  fireEvent.click(screen.getByRole('button', { name: /Work/ }))
  const row = within(screen.getByRole('listitem'))
  rerender(turn(item, false))
  fireEvent.click(row.getByRole('button', { name: 'Undo' }))
  await waitFor(() => expect(invalidate).toHaveBeenCalledWith('chats'))
  rerender(turn({...item, kind: 'wiki_edit', status:'undone', undoable: false}, false))
  expect(row.getByText('Undone')).toBeTruthy()
  expect(row.queryByRole('button', { name: 'Undo' })).toBeNull()
})

it('anchors web_search interactions to their owning turn and shows WebLinks on non-last turns', () => {
  const webPart = {
    type: 'web_search' as const, id: 'ws-1', engine: 'codex' as const, query: 'skaz docs',
    allowed_domains: [], blocked_domains: [], status: 'allowed' as const, auto: false, reason: null, links: [],
  }
  const first: Turn = {
    id: 'turn-1',
    answers: [{
      id: 'a-1', seq: 1, role: 'assistant', engine: 'codex', state: 'done', model: null,
      failure: null, saved_page_id: null, input: null, created_at: '2026-01-01T00:00:00.000Z',
      parts: [webPart],
    }],
  }
  const second: Turn = { id: 'turn-2', answers: [] }
  const searchRecord: BbProductInteraction = {
    id: 'ws-1', kind: 'web_search', status: 'allowed', effect: 'applied',
    title: 'Web search', detail: null, undoable: false, decisions: [],
    webSearch: {
      query: 'skaz docs', engine: 'codex', searcher: null, science: false, browser: false,
      links: [{ title: 'Docs', url: 'https://example.com', site: 'example.com' }],
    },
  }
  const rows = productsByTurn([first, second], [searchRecord])
  expect(rows.get('turn-1')).toEqual([searchRecord])
  expect(rows.get('turn-2')).toBeUndefined()
  render(<TurnView index={0} last={false} chatId="chat" engine="codex" writable turn={first}
    decisions={{ native: [], resolved: [], product: rows.get('turn-1') ?? [] }} />)
  expect(screen.getByTestId('weblinks').textContent).toBe('Web search:1')
})

it('records an added app with a way to Settings, and says why another one failed', () => {
  const added:BbProductInteraction = { id:'app', kind:'mcp_connect', title:'Connect an app', detail:'https://notes.test/mcp',
    status:'allowed', effect:'applied', decisions:[], undoable:false, setup:{local:false,verified:false} }
  const failed:BbProductInteraction = { ...added, id:'skill', kind:'skill_install', title:'Install a skill',
    detail:'https://notes.test/SKILL.md', effect:'failed', setup:{...added.setup!,failure:'The server requires sign-in.'} }
  render(view([added,failed]))
  fireEvent.click(screen.getByRole('button', { name: /Work/ }))
  const [app,skill] = screen.getAllByRole('listitem')
  expect(app!.textContent).toContain('Connect an app · https://notes.test/mcp')
  fireEvent.click(within(app!).getByRole('button',{name:'Settings'}))
  expect(go).toHaveBeenCalledWith('settings',{tab:'skills',tt:'mcp',row:'connections'})
  expect(skill!.textContent).toContain('The server requires sign-in.')
  expect(within(skill!).queryByRole('button',{name:'Settings'})).toBeNull()
})

it('refreshes the tool lists when the agent adds a skill during this visit', () => {
  const skill:BbProductInteraction = { id:'skill', kind:'skill_install', title:'Install a skill', detail:'https://notes.test/SKILL.md',
    status:'allowed', effect:'pending', decisions:[], undoable:false, setup:{local:false,verified:false} }
  const { rerender } = renderHook(({product}) => useChangeNotice('chat',product), {initialProps:{product:[skill]}})
  expect(toast).not.toHaveBeenCalled()
  rerender({product:[{...skill,effect:'applied'}]})
  expect(invalidate).toHaveBeenCalledExactlyOnceWith('settings:skills')
  expect(toast).toHaveBeenCalledWith('Skill installed','ok',expect.objectContaining({label:'Settings'}))
})
