import {act, fireEvent, render, screen} from '@testing-library/react'
import type {ReactNode} from 'react'
import {afterEach, beforeEach, expect, it, vi} from 'vitest'
import Catalog, {loadPage} from './catalog'
import type {Entry} from './model'

const api = vi.hoisted(() => ({
  bbList: vi.fn(), get: vi.fn(), go: vi.fn(), useData: vi.fn(), reload: vi.fn(),
  api:{bbChat:vi.fn()}, invalidate:vi.fn(),
  Panel: ({children}:{children:ReactNode}) => children,
}))
vi.mock('../core', async () => {
  const {useFinder, RenameBar} = await import('../shared/finder')
  return {...api, useFinder, RenameBar, Icon:() => null, Popover:api.Panel, Side:api.Panel, Titlebar:api.Panel,
    SelectionBar:() => null, useLook:() => ({restore:true})}
})
vi.mock('./answer', () => ({}))
vi.mock('../shell/OpenFolder', () => ({OpenFolder:() => null}))
vi.mock('../shared/state', () => ({report:vi.fn()}))
vi.mock('../shared/icons', () => ({Icon:() => null}))

const chat: Entry = {
  id:'original', title:'QA', engine:'codex', model:null, effort:null, created_at:'', updated_at:'2026-12-20',
  state:'idle', pinned:false, unread:false, recording_material_id:null, folder_ids:[], last_preview:'',
}
const archive = {...chat,id:'archive',archived:true,title:'Old answers'}
beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('ResizeObserver',class {observe() {} disconnect() {}})
  vi.stubGlobal('IntersectionObserver',class {observe() {} disconnect() {}})
  api.useData.mockReturnValue({data:{rows:[chat,archive],next:null,bound:new Set()},reload:api.reload})
  document.body.classList.add('kb-app')
})
afterEach(() => {
  // The panel remembers for the whole window whether it shows the history.
  const back = screen.queryByRole('button',{name:'Recent chats'})
  if (back) {fireEvent.click(back)}
  document.body.classList.remove('kb-app')
  localStorage.removeItem('paper.openChatIds')
  vi.unstubAllGlobals()
})

/** A first page with more chats after it. */
const partly = (rows:Array<Entry>) => ({rows,next:{offset:36,legacy:null,archive:null},bound:new Set<string>()})
const showHistory = () => fireEvent.click(screen.getByRole('button',{name:'All chats'}))
const rowOf = (title:string) => screen.getByText(title,{selector:'.sd-row .t'}).closest('button')!

it('shows the newest chats first, keeps an old open one among them and finds the rest in the history', () => {
  const many = Array.from({length:12},(_, i) => ({...chat,id:'c'+i,title:'Chat number '+i,updated_at:'2026-12-'+(20-i)}))
  api.useData.mockReturnValue({data:{rows:[...many,archive],next:null,bound:new Set()},reload:api.reload})
  const view = render(<Catalog current={many[11]}/>)
  const shown = () => [...view.container.querySelectorAll('[data-chat-id]')].map(row => row.getAttribute('data-chat-id'))
  expect(shown()).toEqual(['c0','c1','c2','c3','c4','c5','c6','c11'])
  expect(screen.queryByRole('searchbox')).toBeNull()
  showHistory()
  expect(shown()).toEqual([...many.map(row => row.id),'archive'])
  expect(document.activeElement).toBe(screen.getByRole('searchbox',{name:'Search chats'}))
  fireEvent.click(screen.getByRole('button',{name:'Recent chats'}))
  expect(shown()).toHaveLength(8)
  view.rerender(<Catalog/>)
  act(() => {window.dispatchEvent(new CustomEvent('paper:chats-removed',{detail:['c11']}))})
})

it('distinguishes a cold list, background work and a chat waiting for the user', () => {
  api.useData.mockReturnValue({loading:true,reload:api.reload})
  const view = render(<Catalog/>)
  expect(view.container.querySelector('.sd-list .animal-loader[data-size="panel"]')).toBeTruthy()
  const working = {...chat, state:'answering' as const}
  const waiting = {...working,id:'waiting',waiting_for_user:true}
  api.useData.mockReturnValue({data:{rows:[working,waiting],next:null,bound:new Set()},reload:api.reload})
  view.rerender(<Catalog/>)
  expect(view.container.querySelectorAll('.animal-loader')).toHaveLength(1)
  expect(view.container.querySelector('[data-chat-id="original"] .animal-loader[data-size="icon"]')).toBeTruthy()
  expect(view.container.querySelector('[data-chat-id="waiting"] .w54-wait')).toBeTruthy()
  view.rerender(<Catalog current={working}/>)
  expect(view.container.querySelector('.animal-loader')).toBeNull()
})

it('only shows the pagination indicator while the next list page is actually fetching', async () => {
  let request!: () => void
  let finish!: () => void
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback:(entries:Array<{isIntersecting:boolean}>) => void) {
      request = () => callback([{isIntersecting:true}])
    }
    observe() {}
    disconnect() {}
  })
  const next = {offset:null,legacy:null,archive:36}
  api.useData.mockReturnValue({data:{rows:[chat],next,bound:new Set()},reload:api.reload})
  api.get.mockReturnValueOnce(new Promise(resolve => {finish=()=>resolve({chats:[archive]})}))
  const view = render(<Catalog/>)
  showHistory()
  expect(view.container.querySelector('.animal-loader')).toBeNull()
  act(() => request())
  expect(view.container.querySelector('.sd-list .animal-loader')).toBeTruthy()
  await act(async () => { finish() })
  expect(view.container.querySelector('.animal-loader')).toBeNull()
  expect(screen.getByText(archive.title)).toBeTruthy()
})

it('retains both local and title matches on incomplete text search and offers retry', async () => {
  api.bbList.mockResolvedValueOnce({chats:[chat],boundChatIds:[chat.id],incompleteSearch:true,total:1})
  api.get.mockResolvedValueOnce([archive])
  const page = await loadPage('QA')
  expect(page.rows.map(row => row.id)).toEqual(['archive','original'])
  expect(page.warning?.message).toMatch(/incomplete/)
  api.useData.mockReturnValue({data:page,reload:api.reload})
  render(<Catalog />)
  expect(screen.getByRole('alert').textContent).toMatch(/incomplete/)
  expect(screen.queryByText('No chats match.')).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'Retry'}))
  expect(api.reload).toHaveBeenCalledTimes(1)
})

it('retains hits available from either search provider', async () => {
  api.bbList.mockResolvedValueOnce({chats:[chat],boundChatIds:[chat.id],total:1})
  api.get.mockRejectedValueOnce(new Error('Archive unavailable'))
  const bb = await loadPage('QA')
  expect(bb.rows).toEqual([chat])
  expect(bb.warning?.message).toMatch(/Archive unavailable/)
  api.bbList.mockRejectedValueOnce(new Error('Search unavailable'))
  api.get.mockResolvedValueOnce([archive])
  const local = await loadPage('QA')
  expect(local.rows[0]?.id).toBe('archive')
  expect(local.warning?.message).toMatch(/Search unavailable/)
})

it('finishes Select All when the list refreshes while it is still being collected', async () => {
  const second = {...chat,id:'second',title:'Second'}
  const page = (updated:string) => partly([{...chat,updated_at:updated}])
  const answers:Array<(value:unknown) => void> = []
  api.bbList.mockImplementation(() => new Promise(resolve => {answers.push(resolve)}))
  api.useData.mockReturnValue({data:page('2026-12-20'),reload:api.reload})
  const view = render(<Catalog/>)
  showHistory()
  const chosen = () => [...view.container.querySelectorAll('[aria-selected=true]')].map(row => row.getAttribute('data-chat-id'))
  fireEvent.keyDown(rowOf('QA'),{key:'a',code:'KeyA',metaKey:true})
  expect(answers).toHaveLength(1)
  // An answer in another chat renews the first page before the rest has arrived.
  api.useData.mockReturnValue({data:page('2026-12-21'),reload:api.reload})
  view.rerender(<Catalog/>)
  expect(chosen()).toEqual([])
  await act(async () => {for (const answer of answers) {answer({chats:[second],boundChatIds:[],total:37})}})
  expect(chosen()).toEqual(['original'])
})

it('drops an unfinished Select All when the filter changes', async () => {
  const answers:Array<(value:unknown) => void> = []
  api.bbList.mockImplementation(() => new Promise(resolve => {answers.push(resolve)}))
  api.useData.mockImplementation((key:string) => ({data:partly(key.endsWith(':') ? [chat,{...chat,id:'other',title:'Other'}] : [chat]),reload:api.reload}))
  vi.useFakeTimers()
  try {
    const view = render(<Catalog/>)
    showHistory()
    fireEvent.keyDown(rowOf('QA'),{key:'a',code:'KeyA',metaKey:true})
    fireEvent.change(screen.getByRole('searchbox',{name:'Search chats'}),{target:{value:'QA'}})
    act(() => {vi.advanceTimersByTime(200)})
    await act(async () => {for (const answer of answers) {answer({chats:[],boundChatIds:[],total:2})}})
    expect(answers).toHaveLength(1)
    expect(view.container.querySelectorAll('[aria-selected=true]')).toHaveLength(0)
  } finally {vi.useRealTimers()}
})

it('keeps archive read-only across F2, Enter, double click and context menu', () => {
  render(<Catalog/>)
  expect(screen.queryByText('Old answers')).toBeNull()
  showHistory()
  const row = screen.getByText('Old answers').closest('button')!
  fireEvent.keyDown(row,{key:'F2'})
  fireEvent.keyDown(row,{key:'Enter'})
  expect(api.go).toHaveBeenCalledWith('chats',{c:'archive'})
  fireEvent.doubleClick(row)
  fireEvent.contextMenu(row)
  expect(screen.queryByText('Rename')).toBeNull()
  expect(screen.queryByLabelText('Chat title')).toBeNull()
})

it('opens a chat on Enter, leaves F2 for rename, and ignores composing keystrokes', () => {
  render(<Catalog current={chat}/>)
  const row = rowOf(chat.title)
  fireEvent.keyDown(row,{key:'Enter',isComposing:true})
  fireEvent.keyDown(row,{key:'F2',isComposing:true})
  expect(api.go).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.keyDown(row,{key:'Enter'})
  expect(api.go).toHaveBeenCalledWith('chats',{c:chat.id})
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.keyDown(row,{key:'F2'})
  const input = screen.getByRole('textbox',{name:'Chat title'})
  expect(document.activeElement).toBe(input)
  fireEvent.keyDown(input,{key:'Escape'})
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('closes a rename on navigation before the next snapshot and never restores focus to the old row', () => {
  const next = {...chat,id:'second',title:'Another QA'}
  api.useData.mockReturnValue({data:{rows:[chat,next],next:null,bound:new Set()},reload:api.reload})
  const view = render(<Catalog current={chat} routeId={chat.id}/>)
  const first = rowOf(chat.title)
  const second = rowOf(next.title)
  first.focus()
  fireEvent.keyDown(first,{key:'F2'})
  fireEvent.change(screen.getByRole('textbox',{name:'Chat title'}),{target:{value:'Unsaved rename'}})
  second.focus()
  fireEvent.click(second)
  view.rerender(<Catalog current={chat} routeId={next.id}/>)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(second)
  view.rerender(<Catalog current={next} routeId={next.id}/>)
  fireEvent.keyDown(second,{key:'F2'})
  expect(screen.getByRole<HTMLInputElement>('textbox',{name:'Chat title'}).value).toBe(next.title)
  view.rerender(<Catalog/>)
  expect(screen.queryByRole('dialog')).toBeNull()
  act(() => {window.dispatchEvent(new CustomEvent('paper:chats-removed',{detail:[next.id]}))})
})

it('keeps a later rename open when a save to the previous route finishes', async () => {
  let finish!:()=>void
  api.api.bbChat.mockImplementationOnce(() => new Promise(resolve => {finish=()=>resolve({kind:'done'})}))
  const next = {...chat,id:'second',title:'Another QA'}
  api.useData.mockReturnValue({data:{rows:[chat,next],next:null,bound:new Set()},reload:api.reload})
  const view = render(<Catalog routeId={chat.id}/>)
  fireEvent.keyDown(rowOf(chat.title),{key:'F2'})
  fireEvent.change(screen.getByRole('textbox',{name:'Chat title'}),{target:{value:'A different title'}})
  await act(async () => {fireEvent.click(screen.getByRole('button',{name:'Save'}))})
  expect(api.api.bbChat).toHaveBeenCalledWith({op:'rename',chatId:chat.id,title:'A different title'})
  view.rerender(<Catalog routeId={next.id}/>)
  fireEvent.keyDown(rowOf(next.title),{key:'F2'})
  await act(async () => {finish()})
  expect(screen.getByRole<HTMLInputElement>('textbox',{name:'Chat title'}).value).toBe(next.title)
})

it('allows Escape to cancel a rename when focus has moved outside its portal', () => {
  render(<Catalog/>)
  showHistory()
  const row = rowOf(chat.title)
  row.focus()
  fireEvent.keyDown(row,{key:'F2'})
  const search = screen.getByRole('searchbox')
  search.focus()
  fireEvent.keyDown(search,{key:'Escape',isComposing:true})
  expect(screen.getByRole('dialog')).toBeTruthy()
  fireEvent.keyDown(search,{key:'Escape'})
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(search)
  fireEvent.keyDown(row,{key:'F2'})
  row.focus()
  fireEvent.keyDown(row,{key:'Escape'})
  expect(screen.queryByRole('dialog')).toBeNull()
})

it.each([199,200,201,255])('matches the IPC name limit for %i characters', length => {
  render(<Catalog/>)
  fireEvent.keyDown(rowOf(chat.title), {key:'F2'})
  const input = screen.getByRole('textbox',{name:'Chat title'})
  expect(input.getAttribute('maxlength')).toBe('200')
  fireEvent.change(input, {target:{value:'a'.repeat(length)}})
  expect(screen.getByRole('button',{name:'Save'}).hasAttribute('disabled')).toBe(length>200)
})

it('does not reopen the old tab during a continuation while the router still holds its previous snapshot', () => {
  const next = {...chat,id:'next',title:'Current'}
  const view = render(<Catalog current={chat}/>)
  act(() => {window.dispatchEvent(new CustomEvent('paper:continuation',{detail:{chatId:chat.id,nextChatId:next.id}}))})
  view.rerender(<Catalog current={next}/>)
  expect(JSON.parse(localStorage.getItem('paper.openChatIds') ?? '[]')).toEqual(['next'])
})
