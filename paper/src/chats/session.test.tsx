import {act, render, waitFor} from '@testing-library/react'
import {afterEach, beforeEach, expect, it, vi} from 'vitest'
import type {BbChatRequest, BbChatResponse} from '../types'
import type {Conversation, Draft} from './model'
import type {Pending} from './turn'
import {BesideContext} from './beside'
import Chats, {OwnChat, SideChat} from './index'

type Session = {pending?:Pending; frozen:boolean; onStop:()=>void; onSend:(draft:Draft)=>Promise<void>}
const mock = vi.hoisted(() => ({
  get:vi.fn<(path:string) => Promise<object>>(), go:vi.fn(), invalidate:vi.fn(), report:vi.fn(), reload:vi.fn(), notify:vi.fn(), route:'chat',
  send:vi.fn<(op:BbChatRequest) => Promise<BbChatResponse>>(),
  last:undefined as Session | undefined, error:null as Error | null,
  response:undefined as Conversation | Extract<BbChatResponse,{kind:'redirect'}> | undefined,
}))
vi.mock('../core', () => ({
  api:{bbChat:mock.send}, get:mock.get, go:mock.go, invalidate:mock.invalidate, report:mock.report,
  useRoute:()=>({p:{c:mock.route}}), useIncrementalData:()=>({data:mock.response,error:mock.error,reload:mock.reload}),
  Icon:()=>null, notifyResult:mock.notify, mark:vi.fn(), toast:vi.fn(),
}))
vi.mock('../shared/visibility', () => ({isPageHidden:()=>true}))
vi.mock('./activity', () => ({useTurnHandoff:()=>false}))
vi.mock('./stream', () => ({LiveText:class {begin(){} freeze(){} reset(){}}}))
vi.mock('./catalog', () => ({default:()=>null}))
vi.mock('./turn', () => ({PendingTurn:()=>null}))
vi.mock('../composer', () => ({default:(props:Session)=>{mock.last=props; return null}}))
vi.mock('./thread', () => ({default:(props:Session)=>{mock.last=props; return null}}))
vi.stubGlobal('ResizeObserver', class {observe(){} disconnect(){}})

const draft: Draft = {input:{text:'',mentions:[],attachments:['file'],quotes:[]},context:{},startedAt:22}
function chat():Conversation {
  return {source:'bb',kind:'snapshot',older:null,archived:false,chat:{
    id:'chat', title:'Topic', engine:'hermes', model:null, effort:null, created_at:'', updated_at:'',
    state:'idle', pinned:false, unread:false, recording_material_id:null, folder_ids:[], last_preview:'',
    cursor:1,messages:[{id:'a1',role:'assistant',created_at:'',engine:'hermes',model:null,seq:2,state:'done',
      failure:null,parts:[],input:null,saved_page_id:null,bbAssistant:{turnId:'t1',fragments:[],requestId:'old'}}],
  }}
}
beforeEach(() => {
  vi.clearAllMocks()
  mock.send.mockReset()
  mock.response = chat()
  mock.route = 'chat'
  mock.error = null
})
afterEach(() => {mock.last = undefined})

it('shows one page loader until the chat snapshot is ready', () => {
  mock.response = undefined
  const view = render(<Chats/>)
  expect(view.getByRole('status').textContent).toBe('Loading chat…')
  expect(view.container.querySelector('.animal-loader[data-size="page"]')).toBeTruthy()
  mock.response = chat()
  view.rerender(<Chats/>)
  expect(view.container.querySelector('.animal-loader')).toBeNull()
})

it('stops once after a verified early delivery, while retaining the file and current agent in the optimistic row', async () => {
  let accept!: (reply:BbChatResponse)=>void
  mock.send.mockImplementationOnce(() => new Promise(resolve => {accept=resolve})).mockResolvedValueOnce({kind:'done'})
  render(<Chats/>)
  let delivery!:Promise<void>
  await act(async () => {delivery=mock.last!.onSend({...draft,requestId:'active'})})
  expect(mock.last?.pending).toMatchObject({agent:'Hermes',input:draft.input,started:22})
  act(() => mock.last!.onStop())
  expect(mock.last?.frozen).toBe(true)
  expect(mock.send).toHaveBeenCalledWith({op:'cancelSend',requestId:'active'})
  await act(async () => {
    accept({kind:'sent',delivery:'sent',chatId:'chat',requestId:'active'})
    await delivery
  })
  expect(mock.send.mock.calls.map(([r])=>r.op)).toEqual(['send','cancelSend','stop'])
  expect(mock.send).toHaveBeenLastCalledWith({op:'stop',chatId:'chat',requestId:'active'})
  expect(mock.last?.pending).toBeUndefined()
})

it('cancels a new send before BB starts without switching conversations or losing the draft', async () => {
  mock.route = ''
  mock.response = undefined
  let finish!: (reply:BbChatResponse)=>void
  mock.send.mockImplementationOnce(() => new Promise(resolve => {finish=resolve})).mockResolvedValueOnce({kind:'done'})
  const view = render(<Chats/>)
  let delivery!:Promise<void>
  await act(async () => {delivery=mock.last!.onSend({...draft,requestId:'starting'})})
  const button = view.getByRole('button',{name:'Stop'})
  act(() => {button.click();button.click()})
  expect(mock.send.mock.calls.map(([r])=>r.op)).toEqual(['send','cancelSend'])
  expect(mock.send).toHaveBeenLastCalledWith({op:'cancelSend',requestId:'starting'})
  await act(async () => {
    finish({kind:'sendCancelled'})
    await expect(delivery).rejects.toMatchObject({retain:false, cancelled:true})
  })
  expect(mock.go).not.toHaveBeenCalled()
  expect(view.queryByRole('button',{name:/Stop/})).toBeNull()
  expect(mock.send).toHaveBeenCalledTimes(2)
})

it('preserves the original draft when Stop withdraws the queued send before delivery', async () => {
  let finish!: (reply:BbChatResponse)=>void
  mock.send.mockImplementationOnce(() => new Promise(resolve => {finish=resolve}))
    .mockResolvedValueOnce({kind:'done'}).mockResolvedValueOnce({kind:'sendCancelled'})
  render(<Chats/>)
  let delivery!:Promise<void>
  await act(async () => {delivery=mock.last!.onSend({...draft,requestId:'held'})})
  act(() => {mock.last!.onStop()})
  await act(async () => {
    finish({kind:'sent',delivery:'queued',requestId:'held',chatId:'chat'})
    await expect(delivery).rejects.toMatchObject({retain:false, cancelled:true})
  })
  expect(mock.send).toHaveBeenLastCalledWith({op:'stop',chatId:'chat',requestId:'held'})
  expect(mock.report).not.toHaveBeenCalled()
})

it('retains request identity after uncertain delivery, excluding timestamps from draft comparison', async () => {
  mock.send.mockImplementation(async op => {
    if (op.op !== 'send') {throw new Error('unexpected operation')}
    return {kind:'sent',chatId:'chat',requestId:op.requestId,delivery:mock.send.mock.calls.length === 1 ? 'uncertain' : 'sent'}
  })
  render(<Chats/>)
  await act(async () => {await expect(mock.last!.onSend(draft)).rejects.toMatchObject({retain:true})})
  await act(async () => {await mock.last!.onSend({...draft,startedAt:99})})
  const requests = mock.send.mock.calls.map(([op]) => op.op === 'send' ? op.requestId : undefined)
  expect(requests[0]).toBeTruthy()
  expect(requests[0]).toBe(requests[1])
})

it('coalesces simultaneous stop actions while the native stop is awaiting confirmation', async () => {
  let finish!: (reply:BbChatResponse)=>void
  mock.send.mockImplementation(() => new Promise(resolve => {finish=resolve}))
  const active = chat()
  active.chat.state = 'answering'
  mock.response = active
  render(<Chats/>)
  act(() => { mock.last!.onStop(); mock.last!.onStop() })
  expect(mock.send.mock.calls).toEqual([[{op:'stop',chatId:'chat'}]])
  await act(async () => {finish({kind:'done'})})
})

it('does not let an unrelated late snapshot claim a new pending question', async () => {
  mock.send.mockResolvedValueOnce({kind:'sent',chatId:'chat',requestId:'new',delivery:'sent'})
  const view = render(<Chats/>)
  await act(async () => {await mock.last!.onSend({...draft,requestId:'new'})})
  const late = chat()
  const old = late.chat.messages[0]!
  late.chat.messages = [{...old,id:'late-part'}]
  mock.response = late
  view.rerender(<Chats/>)
  expect(mock.last?.pending?.input).toEqual(draft.input)
  mock.response = {...late,chat:{...late.chat,messages:[old,{...old,id:'q2',role:'user',input:draft.input,bbRequestId:'new'}]}}
  view.rerender(<Chats/>)
  expect(mock.last?.pending).toBeUndefined()
})

it('rejects wrong-chat receipts without navigating or stopping an unrelated session', async () => {
  mock.send.mockResolvedValueOnce({kind:'sent',delivery:'sent',requestId:'wanted',chatId:'other'})
  render(<Chats/>)
  await act(async () => {await expect(mock.last!.onSend({...draft,requestId:'wanted'})).rejects.toMatchObject({retain:true})})
  expect(mock.go).not.toHaveBeenCalled()
  expect(mock.send).toHaveBeenCalledTimes(1)
})

it('redirects an earlier continuation segment to its active leaf and updates the tab', async () => {
  const tab = vi.fn()
  window.addEventListener('paper:continuation',tab,{once:true})
  mock.response = {kind:'redirect',chatId:'leaf'}
  render(<Chats/>)
  await waitFor(() => expect(mock.go).toHaveBeenCalledWith('chats',{c:'leaf'}))
  expect(tab).toHaveBeenCalledWith(expect.objectContaining({detail:{chatId:'chat',nextChatId:'leaf'}}))
})

function side(id: string | undefined, kept = false) {
  const open = vi.fn()
  const about = {key:'st',label:'Question 1',note:'',placeholder:'',studyId:'st'}
  const view = render(<BesideContext.Provider value={{about,focus:true,used:vi.fn(),open}}><SideChat id={id} kept={kept} close={vi.fn()}/></BesideContext.Provider>)
  return {open, view}
}

it('shows a chat started beside a test in the same panel instead of leaving the test', async () => {
  mock.response = undefined
  mock.send.mockResolvedValueOnce({kind:'sent',chatId:'made',requestId:'first',delivery:'sent'})
  const {open, view} = side(undefined)
  expect(view.getByText('New chat')).toBeTruthy()
  await act(async () => {await mock.last!.onSend({...draft,requestId:'first'})})
  expect(open).toHaveBeenCalledExactlyOnceWith('made')
  expect(mock.go).not.toHaveBeenCalled()
})

it('starts over when the chat kept for a test is gone, but not when a chat in use cannot be read', () => {
  mock.response = undefined
  mock.error = new Error('This chat no longer exists.')
  expect(side('old',true).open).toHaveBeenCalledExactlyOnceWith()
  const {open, view} = side('used')
  expect(open).not.toHaveBeenCalled()
  expect(view.getByRole('alert').textContent).toContain('This chat no longer exists.')
})

it('announces a finished answer but not a finished compaction', () => {
  const at = (state:'idle'|'answering',compacting?:true) => {const value = chat(); mock.response = {...value,chat:{...value.chat,state,compacting}}}
  at('answering')
  const view = render(<Chats/>)
  at('answering',true)
  view.rerender(<Chats/>)
  expect(mock.notify).toHaveBeenCalledOnce()
  at('idle')
  view.rerender(<Chats/>)
  expect(mock.notify).toHaveBeenCalledOnce()
  expect(mock.invalidate).toHaveBeenCalledWith('chats:usage:chat')
})

it('replaces the conversation a page remembers only when it is deleted, and keeps it through an outage', async () => {
  mock.response = undefined
  mock.error = new Error('The agent is starting.')
  const gone = vi.fn()
  mock.get.mockResolvedValueOnce({id:'chat'})
  const view = render(<OwnChat id="chat" moved={vi.fn()} gone={gone}/>)
  expect(view.getByRole('alert').textContent).toBe('The agent is starting.')
  await waitFor(() => expect(mock.get).toHaveBeenCalledWith('/kb/chats/chat'))
  view.getByRole('button',{name:'Retry'}).click()
  expect(mock.reload).toHaveBeenCalledTimes(1)
  expect(gone).not.toHaveBeenCalled()
  mock.get.mockRejectedValueOnce(Object.assign(new Error('No such chat'),{status:404}))
  view.rerender(<OwnChat id="deleted" moved={vi.fn()} gone={gone}/>)
  await waitFor(() => expect(gone).toHaveBeenCalledTimes(1))
})
