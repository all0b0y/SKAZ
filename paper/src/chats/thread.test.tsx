import {fireEvent, render, screen, waitFor} from '@testing-library/react'
import {beforeEach, expect, it, vi} from 'vitest'
import type {ReactNode} from 'react'
import type {BbChatMessage, BbChatRequest, BbChatResponse} from '../types'
import type {Conversation, Entry} from './model'
import {LiveText} from './stream'
import Thread from './thread'

const mock = vi.hoisted(() => ({
  go: vi.fn(), report: vi.fn(), bbChat: vi.fn<(op:BbChatRequest) => Promise<BbChatResponse>>(),
  decisions: vi.fn(),
}))
vi.mock('../core', () => ({
  api: {bbChat: mock.bbChat}, Icon: () => null, go: mock.go, report: mock.report,
  invalidate: vi.fn(), toast: vi.fn(), Popover: ({children}: {children: ReactNode}) => <div role="menu">{children}</div>,
}))
vi.mock('../composer', () => ({default: () => null}))
vi.mock('./stream', () => ({LiveText:class {}}))
vi.mock('../composer/references', () => ({tokenLabel:(name:string) => '@' + name}))
vi.mock('../explore/ChatPapers', () => ({useChatPapers: () => new Map()}))
vi.mock('./controls', () => ({Queue: () => null, Selection: () => null, WebGrant: () => null}))
vi.mock('./dialogs', () => ({}))
vi.mock('./undo', () => ({productsByTurn: () => new Map(), UNASSIGNED_TURN: '', UnassignedOperations: () => null}))
vi.mock('./decisions', () => ({needsAnswer: () => false, useDecisions: mock.decisions}))
vi.mock('./history', () => ({useHistory: (c: Conversation) => ({
  messages:c.chat.messages, screen:{current:null}, dock:{current:null}, setFollowing:vi.fn(),
})}))
vi.mock('./turn', () => ({
  TurnView: ({index, engine, retry, live}: {index:number; engine:string; retry?:()=>void; live?:object}) =>
    <div data-testid={'turn-'+index} data-engine={engine} data-live={!!live}>
      {retry && <button type="button" onClick={retry}>Repeat</button>}</div>,
}))

const entry: Entry = {
  id:'chat', title:'Questions', engine:'hermes', model:null, effort:null, created_at:'', updated_at:'',
  state:'idle', pinned:false, unread:false, recording_material_id:null, folder_ids:[], last_preview:'',
}
function message(id:string, role:'user'|'assistant'):BbChatMessage {
  return {id, role, seq:1, engine:'hermes', model:null, created_at:'', state:'done', failure:null, saved_page_id:null,
    input:role === 'user' ? {text:id,mentions:[],attachments:[],quotes:[]} : null, parts:[{type:'text',text:id}]}
}
function chat():Conversation {
  return {kind:'snapshot',source:'bb',archived:false,older:null,chat:{...entry,cursor:1,
    messages:['q1','q2','q3'].flatMap(id => [message(id,'user'),message('a'+id,'assistant')])}}
}
function show(conversation:Conversation) {
  return render(thread(conversation))
}
function thread(conversation:Conversation) {
  return <Thread conversation={conversation} entry={entry} frozen={false}
    live={new LiveText()} onSend={vi.fn()} onStop={vi.fn()} />
}

beforeEach(() => {
  vi.clearAllMocks()
  mock.decisions.mockReturnValue({decisions:{native:[],resolved:[],product:[]},questions:new Map()})
  mock.bbChat.mockImplementation(async op => {
    if (op.op === 'retry') {return {kind:'done',delivery:'sent'}}
    throw new Error('Unexpected action ' + op.op)
  })
})

it('only offers delivery retry when the server reports a failed message', () => {
  show(chat())
  expect(screen.queryByText('Repeat')).toBeNull()
  expect(mock.bbChat).not.toHaveBeenCalled()
})

it('retries a failed delivery directly by message id', async () => {
  show({...chat(),retryMessageId:'failed'})
  fireEvent.click(screen.getByText('Repeat'))
  await waitFor(() => expect(mock.bbChat.mock.calls).toEqual([[{op:'retry',chatId:'chat',messageId:'failed'}]]))
  expect(mock.go).not.toHaveBeenCalled()
})

it('leaves one line where the chat was compacted and does not show the last answer as running meanwhile', () => {
  const value = chat()
  const [,first,,,,last] = value.chat.messages
  first!.bbCompactions = [{id:'c1',state:'done',auto:true,from:83,to:21}]
  last!.bbCompactions = [{id:'c2',state:'running',auto:false}]
  const running = {...value,chat:{...value.chat,state:'answering' as const,compacting:true as const}}
  const view = show(running)
  const line = screen.getByRole('button',{name:'Compacted by itself · 83% → 21%'})
  expect(line.closest('.cpk')?.previousElementSibling).toBe(screen.getByTestId('turn-0'))
  expect(screen.queryByText(/reads a short summary/)).toBeNull()
  fireEvent.click(line)
  expect(screen.getByText(/reads a short summary/)).toBeTruthy()
  expect(screen.getByRole('status').textContent).toBe('Compacting earlier messages…')
  expect(screen.getByTestId('turn-2').dataset.live).toBe('false')

  last!.bbCompactions = [{id:'c2',state:'failed',auto:false,error:'The agent is out of quota.'}]
  view.rerender(thread({...value,chat:{...value.chat,messages:[...value.chat.messages]}}))
  fireEvent.click(screen.getByRole('button',{name:'Could not compact the chat'}))
  expect(screen.getByText('The agent is out of quota. The agent still reads the whole conversation.')).toBeTruthy()
})

it('preserves read-only decision history on archived continuations', () => {
  const value = chat()
  value.archived = true
  value.chat.chainIds = ['original','chat']
  show(value)
  expect(mock.decisions).toHaveBeenCalledWith('chat',['original','chat'],value.chat.messages)
  expect(screen.queryByText('Repeat')).toBeNull()
  fireEvent.click(screen.getByLabelText('More'))
  expect(screen.getByText('Chat overview')).toBeTruthy()
  expect(screen.queryByText('Rename')).toBeNull()
})

it('marks each provider boundary once before and after the new provider has answered', () => {
  const active = chat()
  active.chat.chainIds = ['first','second','chat']
  active.chat.model = 'route:New model'
  active.chat.messages = active.chat.messages.map((message, i) => i < 2 ?
    {...message,engine:'codex',model:'Model A',bbOriginChatId:'first'} :
    i < 4 ? {...message,engine:'opencode',model:'route/Model B',bbOriginChatId:'second'} :
      {...message,model:'route:New model'})
  const empty = {...active,chat:{...active.chat,messages:active.chat.messages.slice(0,4)}}
  const view = show(empty)
  const first = screen.getByTestId('turn-0')
  expect(first.getAttribute('data-engine')).toBe('codex')
  expect(screen.getByTestId('turn-1').getAttribute('data-engine')).toBe('opencode')
  expect(screen.getAllByRole('separator').map(element => element.textContent)).toEqual([
    'Continued with OpenCode · Model B','Continued with Hermes · New model',
  ])
  view.rerender(thread(active))
  expect(screen.getAllByRole('separator')).toHaveLength(2)
  expect(screen.getByTestId('turn-0')).toBe(first)
  const back = {...empty,chat:{...empty.chat,id:'second',engine:'opencode' as const,chainIds:['first','second'],
    messages:empty.chat.messages.map(row => row.bbOriginChatId === 'second' ? {...row,bbOriginChatId:undefined} : row)}}
  view.rerender(thread(back))
  expect(screen.getAllByRole('separator')).toHaveLength(1)
  expect(screen.getByTestId('turn-0')).toBe(first)
})
