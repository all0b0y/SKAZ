import {act, cleanup, fireEvent, render, renderHook, screen, waitFor} from '@testing-library/react'
import type {ReactNode} from 'react'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import type {Draft} from '../chats/model'
import type {AccountList} from '../settings/accounts'
import type {BbChatMessage, BbChatRequest, BbChatResponse, BbChatSnapshot, ChatFileResult, SavedChatFile} from '../types'
import {go, invalidate, send, toast} from '../core'
import {draftStore, dropDraft} from './drafts'
import {addFiles, restoreFile} from './files'
import {Mentions} from './Mentions'
import {refItem,useSuggestions} from './references'
import Composer from './index'
import {BesideContext} from '../chats/beside'
import type {About, Beside} from '../chats/beside'

const local = {mode:'library', sources:[],excluded:[],time_window:'any',sources_only:false,web_mode:'ask',web_revision:'1'}
const route = {p:{}}
const suggestions = {materials:[],pages:[],folders:[],chats:['other','parent','current'].map(id => ({id,title:id}))}
const status = ['codex','acp-hermes-agent','acp-opencode'].map(id=>({id,enabled:true,health:'ready'}))
const prefs = {default:'codex',last_choices:{},providers:{},models:{},provider_models:{},hidden_agents:[],favorites:[]}
const model = {id:'m',displayName:'M',isDefault:true,reasoning:['low','high'],defaultReasoning:'high'}
const reload = vi.fn()
const checkAgents = vi.fn()
let missingFolder = false
type Catalog = {data?:Array<typeof model>,error?:Error,reload:typeof reload,loading?:boolean}
let models:Catalog
type Agents = {data?:typeof status,error?:Error,loading?:boolean}
let statuses:Agents
const apiChat = vi.fn<(request:BbChatRequest)=>Promise<BbChatResponse>>()
const addFile = vi.fn<(file:File)=>Promise<ChatFileResult>>()
const saveFile = vi.fn<(id:string)=>Promise<SavedChatFile>>()
const emptyAccounts = {agents:{codex:[],opencode:[],hermes:[]},accounts:[],providers:[]}
let accounts:AccountList = emptyAccounts
const chat: BbChatSnapshot = {
  id:'test-flow',title:'Topic',engine:'codex',model:'m',effort:'high',state:'idle',messages:[],pinned:false,unread:false,
  waiting_for_user:false,cursor:0,updated_at:'2026-01-01T00:00:00.000Z',created_at:'2026-01-01T00:00:00.000Z',
  last_preview:'',recording_material_id:null,folder_ids:[],
}
vi.mock('../shared/state', () => ({useLook:()=>({motion:'calm'})}))
vi.mock('../core', async () => ({
  api:{bbChat:(r:BbChatRequest)=>apiChat(r),chatFiles:{add:(f:File)=>addFile(f),picture:async()=>null,save:(id:string)=>saveFile(id)}},go:vi.fn(),useRoute:()=>route,useLook:()=>({motion:'calm'}),Icon:(await import('../shared/icons')).Icon,Brand:()=>null,
  Popover:({children}:{children:ReactNode})=><div>{children}</div>,
  useData:(key:string) => {
    if (key?.startsWith('agents:models:')) {return models}
    if (key?.startsWith('mentions:')) {
      return {data:suggestions}
    }
    if (key?.startsWith('folders:chat-group:')) {return {data:[{id:'group-a',name:'Course A'}]}}
    if (key?.startsWith('folders:focus:')) {return {data:!missingFolder, reload}}
    if (key==='agents:statuses') {return {...statuses, reload:checkAgents}}
    return {data:key==='agents:prefs' ? prefs : key==='settings:accounts' ? accounts :
      key==='settings:search' ? {focus:local} : key==='focus:test-flow' ? {...local} : undefined, reload}
  },
  get:vi.fn(async () => local),report:vi.fn(),toast:vi.fn(),openReader:vi.fn(),mark:vi.fn(),invalidate:vi.fn(),publishData:vi.fn(),
  send:vi.fn(async (_method:string,path:string,body:unknown) => path.endsWith('/search-rules') ? Object.assign(local,body) : undefined),
}))
vi.mock('./Usage',()=>({Usage:()=>null}))
vi.mock('./Animals',()=>({Animals:()=>null}))
vi.mock('./Tools',()=>({
  Tools:({insert}:{insert:(command:string)=>void})=><button type="button" onClick={()=>insert('/test')}>Use command</button>,
  Slash:()=> <span>Commands</span>,
}))
beforeEach(() => {
  accounts = emptyAccounts
  missingFolder = false
  vi.stubGlobal('skazPaper',{warmup:async()=>undefined})
  vi.stubGlobal('ResizeObserver',class { observe(){} disconnect(){} })
  models = {data:[model],reload}
  statuses = {data:status}
  Object.assign(local,{web_mode:'ask',mode:'library',web_revision:'1'})
  apiChat.mockResolvedValue({kind:'done'})
})
afterEach(() => {cleanup();void dropDraft('test-flow');void dropDraft('new');void dropDraft('beside');vi.unstubAllGlobals();vi.clearAllMocks()})
const field = () => screen.getByLabelText<HTMLTextAreaElement>('Message')
const type = (text:string) => fireEvent.change(field(),{target:{value:text,selectionStart:text.length}})
const insertPassage = (text:string) => act(()=>{window.dispatchEvent(new CustomEvent('paper:prompt',{detail:{text}}))})
const click = (name:string) => fireEvent.click(screen.getByRole('button',{name}))
const submit = () => fireEvent.keyDown(field(),{key:'Enter'})
const sender = () => vi.fn<(request:Draft)=>Promise<void>>().mockResolvedValue(undefined)
function open(onSend = sender(),home=false) {
  return render(<Composer home={home} busy={false} chat={home ? undefined : chat} onSend={onSend} onStop={vi.fn()}/>)
}

it('CH-17 restores a failed delivery to the originating chat after switching and reuses its request id', async () => {
  let fail: ((error:Error)=>void) | undefined
  const sendDraft = sender().mockImplementationOnce(()=>new Promise((_,reject)=>{fail=reject}))
  const original=open(sendDraft)
  type('A')
  submit()
  const id = sendDraft.mock.calls[0]?.[0].requestId
  expect(id).toBeTruthy()
  original.unmount()
  const other = open(sender(),true)
  type('B')
  await act(async () => {fail?.(new Error('Lost response'))})
  expect(field().value).toBe('B')
  other.unmount()
  open(sendDraft)
  expect(field().value).toBe('A')
  await act(async () => {submit()})
  expect(sendDraft.mock.calls[1]?.[0].requestId).toBe(id)
  expect(field().value).toBe('')
})
it.each(['BB_ACCOUNT_CHANGED', 'BB_ACCOUNT_UNAVAILABLE'])('refreshes stale accounts and preserves typed text on %s',async code=>{
  accounts={...selection('one'),revision:'a'.repeat(32)}
  const sendDraft=sender().mockRejectedValueOnce(Object.assign(new Error('Review the connection.'),{code,retain:false}))
  open(sendDraft)
  type('Review this')
  await act(async()=>{submit()})
  expect(sendDraft).toHaveBeenCalledOnce()
  expect(field().value).toBe('Review this')
  expect(invalidate).toHaveBeenCalledWith('settings:accounts')
})
it('CH-18 inserts Tools at a selection boundary and allows Undo without losing a mention', () => {
  const item = refItem('material','file','Note')
  draftStore(chat.id).edit({text:'a @Note b',tokens:[{start:2,label:'@Note',item}],refs:[]})
  open()
  field().setSelectionRange(2,7)
  click('Tools')
  click('Use command')
  expect(field().value).toBe('a /test @Note b')
  expect(draftStore(chat.id).read().current.tokens[0]?.start).toBe(8)
  expect(field().value.slice(field().selectionStart,field().selectionEnd)).toBe('@Note')
  fireEvent.keyDown(field(),{key:'z',code:'KeyZ',metaKey:true})
  expect(field().value).toBe('a @Note b')
})
it('CH-19, CH-60, CH-61 restores the same agent-only scope and keeps focus in the radio group', async () => {
  const first = open(sender(),true)
  expect(field().placeholder).not.toContain('/ for tools')
  const group = screen.getByRole('radio',{name:'Library'})
  group.focus()
  fireEvent.keyDown(group,{key:'ArrowRight'})
  expect(document.activeElement).toBe(screen.getByRole('radio',{name:'Materials'}))
  fireEvent.keyDown(document.activeElement!,{key:'End'})
  expect(document.activeElement).toBe(screen.getByRole('radio',{name:'Agent'}))
  type('A draft')
  first.unmount()
  const sendDraft = sender()
  open(sendDraft,true)
  expect(screen.getByRole('radio',{name:'Agent'}).getAttribute('aria-checked')).toBe('true')
  await act(async()=>{submit()})
  expect(sendDraft.mock.calls[0]?.[0].searchRules?.mode).toBe('agent')
})
it.each([true, false])('CH-19 checks a restored folder before sending (missing %s)', async missing => {
  missingFolder = missing
  draftStore('new').patch({
    current:{text:'From this folder',refs:[],tokens:[]},
    focus:{mode:'materials',web_mode:'ask',time_window:'any',sources_only:true,
      excluded:[],sources:[{id:'a',title:'Physics',kind:'folder'}]},
  })
  const sendDraft = sender()
  open(sendDraft,true)
  expect(!!screen.queryByText(/folder is unavailable/i)).toBe(missing)
  await act(async()=>{submit()})
  if (missing) {
    expect(sendDraft).not.toHaveBeenCalled()
    expect(field().value).toBe('From this folder')
    expect(reload).toHaveBeenCalled()
  } else {
    expect(sendDraft.mock.calls[0]?.[0].searchRules).toMatchObject({mode:'materials',sources:['a'],sources_only:true})
  }
})

it('keeps the home composer free of preset questions in every mode', async () => {
  const sendDraft = sender()
  open(sendDraft,true)
  type('My own question')
  for (const name of ['Agent','Materials','Wiki','Library']) {
    await act(async()=>{fireEvent.click(screen.getByRole('radio',{name}))})
    expect(document.querySelector('.hm-chips, .hm [data-act="chip"]')).toBeNull()
    expect(field().value).toBe('My own question')
  }
  expect(sendDraft).not.toHaveBeenCalled()
})

it('CH-20 asks before replacing the draft and attachments with text from another view', async () => {
  const sendDraft = sender()
  open(sendDraft,true)
  type('Draft')
  act(()=>{window.dispatchEvent(new CustomEvent('paper:attach',{detail:{chatId:'',items:[{id:'file',title:'File'}]}}))})
  insertPassage('Selected passage')
  click('Cancel')
  expect(field().value).toBe('Draft')
  insertPassage('Selected passage')
  click('Replace text and remove sources')
  expect(sendDraft).not.toHaveBeenCalled()
  await act(async()=>{submit()})
  expect(sendDraft.mock.calls[0]?.[0].input.attachments).toEqual([])
})
it('CH-14 keeps the picker closed on a cold Enter, spins in Send and distinguishes loading from unsupported reasoning', async () => {
  models = {loading:true,reload}
  const sendDraft=sender()
  const view=open(sendDraft)
  type('Keep this')
  submit()
  expect(view.container.querySelector('.cmp-go .animal-loader')).toBeTruthy()
  expect(screen.getByRole('button',{name:'Agent, model and reasoning'}).getAttribute('aria-expanded')).toBe('false')
  expect(field().value).toBe('Keep this')
  expect(sendDraft).not.toHaveBeenCalled()
  click('Agent, model and reasoning')
  expect(view.container.querySelectorAll('.animal-loader')).toHaveLength(1)
  expect(screen.queryByText(/picks its own reasoning/)).toBeNull()
  click('Agent, model and reasoning')
  models = {data:[model],reload}
  view.rerender(<Composer home={false} busy={false} chat={chat} onSend={sendDraft} onStop={vi.fn()}/>)
  expect(view.container.querySelector('.animal-loader')).toBeNull()
  await act(async()=>{submit()})
  expect(sendDraft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({model:'m',reasoning:'high'}))
})
const cold = () => {statuses = {loading:true};models = {reload}}
const again = (view:ReturnType<typeof open>, onSend:ReturnType<typeof sender>) =>
  view.rerender(<Composer home={false} busy={false} chat={chat} onSend={onSend} onStop={vi.fn()}/>)
describe('an agent that is still starting', () => {
  it('shows the chosen agent without a warning or Retry and sends the early Enter once', async () => {
    cold()
    const sendDraft = sender()
    const view = open(sendDraft)
    type('Early question')
    expect(screen.getByRole('button',{name:'Agent, model and reasoning'}).textContent).toMatch(/^m.*High/i)
    expect(view.container.querySelector('.cmp-alert')).toBeNull()
    expect(screen.queryByRole('button',{name:'Retry'})).toBeNull()
    expect(screen.getByRole('button',{name:'Send'}).getAttribute('aria-disabled')).toBeNull()
    submit()
    submit()
    expect(sendDraft).not.toHaveBeenCalled()
    expect(field().value).toBe('Early question')
    expect(screen.getByText('Sends as soon as Codex is ready.')).toBeTruthy()
    expect(view.container.querySelector('.cmp-go .animal-loader')).toBeTruthy()
    // Agents answer first, their models a moment later.
    statuses = {data:status}
    models = {loading:true,reload}
    await act(async()=>{again(view,sendDraft)})
    expect(sendDraft).not.toHaveBeenCalled()
    models = {data:[model],reload}
    await act(async()=>{again(view,sendDraft)})
    expect(sendDraft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      model:'m',reasoning:'high',input:expect.objectContaining({text:'Early question'})}))
    expect(toast).not.toHaveBeenCalled()
    expect(view.container.querySelector('.cmp-go .animal-loader')).toBeNull()
  })

  it.each([
    ['the text is changed', () => {type('Early question, still writing')}],
    ['Send is pressed again', () => {click('Cancel sending')}],
    ['the model menu is opened', () => {click('Agent, model and reasoning')}],
  ])('keeps the message in the field when %s', async (_,change) => {
    cold()
    const sendDraft = sender()
    const view = open(sendDraft)
    type('Early question')
    submit()
    act(change)
    expect(screen.queryByText(/Sends as soon/)).toBeNull()
    statuses = {data:status}
    models = {data:[model],reload}
    await act(async()=>{again(view,sendDraft)})
    expect(sendDraft).not.toHaveBeenCalled()
    expect(field().value).toContain('Early question')
  })

  it('says why it did not start, keeps the message and tries again with Send', async () => {
    cold()
    const sendDraft = sender()
    const view = open(sendDraft)
    type('Early question')
    submit()
    statuses = {error:new Error('The agent service did not start.')}
    await act(async()=>{again(view,sendDraft)})
    expect(screen.getByText(/The agent service did not start\./)).toBeTruthy()
    expect(screen.queryByRole('button',{name:'Retry'})).toBeNull()
    expect(screen.getByRole('button',{name:'Agent, model and reasoning'}).getAttribute('aria-expanded')).toBe('false')
    expect(field().value).toBe('Early question')
    expect(checkAgents).not.toHaveBeenCalled()
    checkAgents.mockImplementationOnce(()=>{statuses = {loading:true}})
    await act(async()=>{submit()})
    expect(checkAgents).toHaveBeenCalledOnce()
    statuses = {data:status}
    models = {data:[model],reload}
    await act(async()=>{again(view,sendDraft)})
    expect(sendDraft).toHaveBeenCalledOnce()
  })

  it('does not send to an agent that turned out to be signed out', async () => {
    cold()
    const sendDraft = sender()
    const view = open(sendDraft)
    type('Early question')
    submit()
    statuses = {data:status.map(row=>row.id==='codex' ? {...row,health:'unauthenticated'} : row)}
    await act(async()=>{again(view,sendDraft)})
    expect(sendDraft).not.toHaveBeenCalled()
    expect(field().value).toBe('Early question')
    expect(view.container.querySelector('.cmp-go .animal-loader')).toBeNull()
  })
})
it('CH-14 blocks an unknown model, offers Retry and preserves the question and focus', async () => {
  models = {error:new Error('Catalog offline'),reload}
  const sendDraft=sender()
  const view=open(sendDraft)
  type('Keep this')
  submit()
  click('Retry')
  expect(reload).toHaveBeenCalledOnce()
  expect(sendDraft).not.toHaveBeenCalled()
  expect(field().value).toBe('Keep this')
  models = {data:[model],reload}
  view.rerender(<Composer home={false} busy={false} chat={chat} onSend={sendDraft} onStop={vi.fn()}/>)
  click('Agent, model and reasoning')
  await act(async()=>{submit()})
  expect(sendDraft).toHaveBeenCalledOnce()
})
it('CH-05 re-reads the grant after a revocation before copying defaults', async () => {
  open()
  click('Library')
  expect(screen.getByText(/Starts from Settings/).querySelector('use')?.getAttribute('href')).toBe('#i-chevron-right')
  await act(async()=>{click('Allow')})
  Object.assign(local,{web_mode:'ask',web_revision:'revoked'})
  await act(async()=>{click('Use for new chats')})
  expect(send).toHaveBeenLastCalledWith('PUT','/kb/settings/search',expect.objectContaining({
    source_chat_id:chat.id,source_web_revision:'revoked',focus:expect.objectContaining({web_mode:'ask'}),
  }))
})
it('CH-21 keeps a deliberate pin but never pins a Where from lookup', () => {
  const pin = {chatId:chat.id,text:'quote',messageId:'msg',index:0}
  const view = open()
  act(()=>{window.dispatchEvent(new CustomEvent('paper:pin',{detail:{...pin,ask:'where' as const}}))})
  expect(toast).toHaveBeenCalled()
  expect(screen.queryByText('Explain more')).toBeNull()
  act(()=>{window.dispatchEvent(new CustomEvent('paper:pin',{detail:pin}))})
  view.unmount()
  open()
  expect(screen.getByText('Explain more')).toBeTruthy()
})
it('CH-34 previews a visual request, waits for explicit consent and sends text_only', async () => {
  apiChat.mockResolvedValue({kind:'sources',sources:[{kind:'attachment',index:0,state:'included'}],requires_visual:true,can_text_only:true})
  const sendDraft = sender()
  open(sendDraft)
  act(()=>{window.dispatchEvent(new CustomEvent('paper:attach',{detail:{chatId:chat.id,items:[{id:'file',title:'PDF'}]}}))})
  type('Explain the chart')
  await act(async()=>{submit()})
  expect(sendDraft).not.toHaveBeenCalled()
  expect(screen.queryByText(/Sources ·|Refresh sources/)).toBeNull()
  fireEvent.click(screen.getByLabelText(/Text only/))
  expect(sendDraft).not.toHaveBeenCalled()
  await act(async()=>{submit()})
  await waitFor(()=>expect(sendDraft).toHaveBeenCalledOnce())
  expect(sendDraft.mock.calls[0]?.[0].input.text_only).toBe(true)
})
it('CH-60/62 cycles the focus modes and reports the effective web policy in Agent mode', async () => {
  open()
  click('Library')
  await act(async () => {click('Off')})
  const group = screen.getByRole('radio',{name:/Library/})
  await act(async () => {fireEvent.keyDown(group,{key:'ArrowLeft'})})
  expect(screen.getByRole('radio',{name:/Agent Web off/})).toBe(document.activeElement)
  expect(screen.queryByText('Web only')).toBeNull()
  await act(async () => {fireEvent.keyDown(document.activeElement!,{key:'ArrowDown'})})
  expect(screen.getByRole('radio',{name:/Library/})).toBe(document.activeElement)
})
it('refreshes the open thread when the scope is committed without closing the editor',async()=>{
  const changed=vi.fn()
  window.addEventListener('paper:scope:test-flow',changed)
  try {
    open()
    type('Keep the draft')
    click('Library')
    await act(async()=>{fireEvent.click(screen.getByRole('radio',{name:/Agent/}))})
    expect(changed).toHaveBeenCalledOnce()
    expect(invalidate).toHaveBeenCalledWith('chats:thread:test-flow')
    expect(field().value).toBe('Keep the draft')
  } finally {window.removeEventListener('paper:scope:test-flow',changed)}
})
it('CH-15 labels disabled agents separately from sign-in failures', () => {
  const disabled = status[1]!
  disabled.enabled=false
  try {
    open()
    click('Agent, model and reasoning')
    expect(screen.getByRole('button',{name:/Hermes Off/})).toBeTruthy()
  } finally {disabled.enabled=true}
})
it('L04 returns focus to Message on closing the model menu and accepts a single Enter', async () => {
  const sendDraft = sender()
  open(sendDraft)
  type('Hi')
  const picker = screen.getByRole('button',{name:'Agent, model and reasoning'})
  picker.focus()
  fireEvent.click(picker)
  fireEvent.click(picker)
  expect(document.activeElement).toBe(field())
  await act(async()=>{submit();fireEvent.keyDown(field(),{key:'Enter',repeat:true})})
  expect(sendDraft).toHaveBeenCalledOnce()
})
it('CH-29 reports each inaccessible reference and can remove only the affected one', async () => {
  apiChat.mockResolvedValue({kind:'sources',sources:[{kind:'attachment',index:0,state:'included'},
    {kind:'attachment',index:1,state:'unavailable',reason:'BB_ATTACHMENT_UNAVAILABLE'}],requires_visual:false,can_text_only:false})
  const sendDraft = sender()
  open(sendDraft)
  act(()=>{window.dispatchEvent(new CustomEvent('paper:attach',{detail:{chatId:chat.id,items:[{id:'a',title:'One'},{id:'b',title:'Two'}]}}))})
  await act(async()=>{submit()})
  expect(sendDraft).not.toHaveBeenCalled()
  expect(screen.getByRole('alert').textContent).toContain('Two')
  expect(screen.queryByText(/BB_ATTACHMENT_UNAVAILABLE/)).toBeNull()
  click('Remove Two')
  apiChat.mockResolvedValue({kind:'sources',sources:[{kind:'attachment',index:0,state:'included'}],requires_visual:false,can_text_only:true})
  await act(async()=>{submit()})
  expect(sendDraft.mock.calls[0]?.[0].input.attachments).toEqual(['a'])
})

it('keeps an inline @mention when the same material is removed with its cross', async () => {
  const item = refItem('material','file','Note')
  draftStore(chat.id).edit({text:'See @Note now',tokens:[{start:4,label:'@Note',item}],refs:[item]})
  const sendDraft = sender()
  apiChat.mockResolvedValue({kind:'sources',sources:[{kind:'mention',index:0,state:'included'}],requires_visual:false,can_text_only:true})
  open(sendDraft)
  expect(document.querySelector('.cmp details')).toBeNull()
  expect(screen.getByLabelText('Remove Note').querySelector('use')?.getAttribute('href')).toBe('#i-x')
  click('Remove Note')
  expect(field().value).toBe('See @Note now')
  expect(screen.queryByLabelText('Remove Note')).toBeNull()
  await act(async()=>{submit()})
  expect(sendDraft.mock.calls[0]?.[0].input.mentions.map(x=>x.id)).toEqual(['file'])
})

const selection = (id:string):AccountList => ({
  agents:{codex:['one','two'],opencode:[],hermes:[]},active:{codex:{openai:id}},providers:[],
  accounts:['one','two'].map(value=>({id:value,label:'Work',provider:'openai',kind:'key',state:'ok',
    checked_at:null,base_url:null,key_last4:null,external_agent:null})),
})
it.each(['another account','a replacement key'])('keeps the draft when %s is selected during source review on the same model',async change=>{
  accounts={...selection('one'),revision:'a'.repeat(32)}
  let finish!: (reply:BbChatResponse)=>void
  const sources = {kind:'sources' as const,sources:[{kind:'mention' as const,index:0,state:'included' as const}],requires_visual:false,can_text_only:true}
  apiChat.mockResolvedValue(sources)
  apiChat.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
  const sendDraft = sender()
  draftStore(chat.id).edit({text:'See @Note',tokens:[{start:4,label:'@Note',item:refItem('material','n','Note')}],refs:[]})
  const view=open(sendDraft)
  await waitFor(()=>expect(apiChat).toHaveBeenCalledOnce())
  submit()
  accounts=change==='another account' ? {...selection('two'),revision:'a'.repeat(32)} : {...selection('one'),revision:'b'.repeat(32)}
  view.rerender(<Composer home={false} busy={false} chat={chat} onSend={sendDraft} onStop={vi.fn()}/>)
  await act(async()=>{finish(sources)})
  expect(sendDraft).not.toHaveBeenCalled()
  expect(field().value).toBe('See @Note')
  await act(async()=>{submit()})
  expect(sendDraft).toHaveBeenCalledOnce()
  expect(apiChat).toHaveBeenCalledTimes(2)
  expect(sendDraft.mock.calls[0]?.[0].accountRevision).toBe((change==='another account' ? 'a' : 'b').repeat(32))
})

it('shares an automatic check with Enter, never sending an edited draft or showing a duplicate list', async () => {
  let finish!: (reply:BbChatResponse)=>void
  apiChat.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
  const sendDraft = sender()
  draftStore(chat.id).edit({text:'See @Note',tokens:[{start:4,label:'@Note',item:refItem('material','n','Note')}],refs:[]})
  open(sendDraft)
  await waitFor(()=>expect(apiChat).toHaveBeenCalledOnce())
  submit()
  type('See nothing')
  await act(async()=>{finish({kind:'sources',sources:[{kind:'mention',index:0,state:'included'}],requires_visual:false,can_text_only:true})})
  expect(apiChat).toHaveBeenCalledOnce()
  expect(sendDraft).not.toHaveBeenCalled()
  expect(screen.queryByText(/Sources ·|Refresh sources|Checking sources/)).toBeNull()
  await act(async()=>{submit()})
  expect(sendDraft.mock.calls[0]?.[0].input).toMatchObject({text:'See nothing',mentions:[]})
})

it('lets Send retry an unavailable file without a second set of controls', async () => {
  const sendDraft = sender()
  draftStore(chat.id).edit({text:'',tokens:[],refs:[{...refItem('material','f','Fieldwork'),attachment:true}]})
  apiChat.mockRejectedValueOnce(new Error('Busy')).mockResolvedValueOnce({
    kind:'sources',sources:[{kind:'attachment',index:0,state:'included'}],requires_visual:false,can_text_only:true})
  open(sendDraft)
  await act(async()=>{submit()})
  expect(screen.getByRole('alert').textContent).toContain('Busy')
  expect(sendDraft).not.toHaveBeenCalled()
  await act(async()=>{submit()})
  expect(sendDraft.mock.calls[0]?.[0].input.attachments).toEqual(['f'])
})

it.each([['Backspace',6],['Delete',0]] as const)('removes just the first of two identical @labels with %s', async (key,pos) => {
  const first = refItem('material','first','Note')
  const second = refItem('material','second','Note')
  draftStore(chat.id).edit({text:'@Note @Note ',tokens:[{start:0,label:'@Note',item:first},{start:6,label:'@Note',item:second}],
    refs:[{...first,attachment:true}]})
  const sendDraft = sender()
  apiChat.mockResolvedValue({kind:'sources',sources:[{kind:'mention',index:0,state:'included'},{kind:'attachment',index:0,state:'included'}],
    requires_visual:false,can_text_only:true})
  open(sendDraft)
  field().setSelectionRange(pos,pos)
  fireEvent.keyDown(field(),{key})
  expect(field().value).toBe('@Note ')
  expect(field().selectionStart).toBe(0)
  expect(screen.getByLabelText('Remove Note')).toBeTruthy()
  await act(async()=>{submit()})
  expect(sendDraft.mock.calls[0]?.[0].input.mentions.map(x=>x.id)).toEqual(['second'])
  expect(sendDraft.mock.calls[0]?.[0].input.attachments).toEqual(['first'])
})
it('PR-01 keeps history private on request, restores local unsent data only by choice and never transfers a request ID', async () => {
  apiChat.mockResolvedValueOnce({kind:'continuation',version:'v9',text:'Previous questions',files:[{id:'f',name:'Notes.txt'}]})
    .mockResolvedValueOnce({kind:'forked',chatId:'followup'})
  const sendDraft = sender()
  open(sendDraft)
  type('Local only')
  click('Agent, model and reasoning')
  await act(async()=>{click('OpenCode')})
  expect(screen.getByText(/Earlier messages stay on your screen/)).toBeTruthy()
  expect(screen.getByText(/The preview shows file names and IDs/)).toBeTruthy()
  expect(screen.getByRole<HTMLInputElement>('checkbox',{name:'Notes.txt'}).checked).toBe(false)
  const summary = screen.getByText(/Review the exact text/).closest('summary.chat-disclosure')
  expect(summary?.querySelector('use')?.getAttribute('href')).toBe('#i-chevron-right')
  fireEvent.click(screen.getByText(/Review the exact text/))
  expect(summary?.closest('details')?.open).toBe(true)
  await act(async()=>{click('Continue without history')})
  expect(apiChat).toHaveBeenLastCalledWith(expect.objectContaining({
    op:'continueWith',providerId:'acp-opencode',version:'v9',includeHistory:false,
  }))
  expect(JSON.stringify(apiChat.mock.calls)).not.toContain('Local only')
  const store = draftStore('followup')
  expect(store.read().current.text).toBe('')
  expect(store.read().recovered[0]?.text).toBe('Local only')
  expect(sendDraft).not.toHaveBeenCalled()
  await dropDraft('followup')
})

it('CH-28 excludes this entire conversation, including earlier linked sessions, from @chat', () => {
  const result = renderHook(() => useSuggestions('',12,'current',['parent','current']))
  expect(result.result.current.items.map(item => item.id)).toEqual(['other'])
})
it('shows keyboard icons for mentions and keeps the selected option free of shortcut text', () => {
  const input = document.createElement('textarea')
  const pick = vi.fn()
  render(<Mentions field={input} anchor={document.body} chatId="current" chain={['parent','current']} q="" pick={pick} close={vi.fn()}/>)
  const option = screen.getByRole('option',{selected:true})
  expect(option.querySelector('kbd[aria-hidden=true] use')?.getAttribute('href')).toBe('#i-corner-down-left')
  expect(screen.getByLabelText('Arrow up').querySelector('use')?.getAttribute('href')).toBe('#i-arrow-up')
  expect(screen.getByLabelText('Arrow down').querySelector('use')?.getAttribute('href')).toBe('#i-arrow-down')
  expect(screen.getByLabelText('Enter').querySelector('use')?.getAttribute('href')).toBe('#i-corner-down-left')
  expect(screen.getByText('Tab')).toBeTruthy()
  fireEvent.keyDown(input,{key:'Enter'})
  expect(pick).toHaveBeenCalledWith(expect.objectContaining({id:'other'}))
})
it('QA-03 shows the name and stable ID of the bound group', () => {
  render(<Composer home={false} chat={{...chat,folder_ids:['group-a']}} busy={false} onSend={sender()} onStop={vi.fn()}/>)
  click('Course A')
  expect(screen.getByText(/Course A .*group-a/)).toBeTruthy()
})
it('CH-20 appends a prompt only after confirmation and shows exactly the files that will go out', async () => {
  const sendDraft = sender()
  apiChat.mockResolvedValue({kind:'sources',sources:[{kind:'attachment',index:0,state:'included'}],requires_visual:false,can_text_only:true})
  open(sendDraft,true)
  type('Draft')
  act(()=>{window.dispatchEvent(new CustomEvent('paper:attach',{detail:{chatId:'',items:[{id:'f',title:'File'}]}}))})
  const question = 'Selected passage'
  insertPassage(question)
  click('Append and keep sources')
  expect(sendDraft).not.toHaveBeenCalled()
  expect(field().value).toBe('Draft\n'+question)
  await act(async()=>{submit()})
  expect(sendDraft.mock.calls[0]?.[0].input).toMatchObject({text:'Draft\n'+question,attachments:['f']})
})
it('PR-01 does not start another session while an answer is still running', async () => {
  const stop = vi.fn()
  render(<Composer home={false} chat={{...chat,state:'answering'}} busy onSend={sender()} onStop={stop}/>)
  click('Agent, model and reasoning')
  await act(async()=>{click('OpenCode')})
  expect(screen.getByRole<HTMLButtonElement>('button',{name:'Continue without history'}).disabled).toBe(true)
  click('Stop answer')
  expect(stop).toHaveBeenCalledOnce()
  expect(apiChat).not.toHaveBeenCalled()
})

it('sends an early Enter once after preview even when sources are partial and keeps its version',async()=>{
  const sendDraft=sender()
  apiChat.mockResolvedValue({kind:'sources',revision:'e'.repeat(64),sources:[
    {kind:'attachment',index:0,state:'partial',from_seg:2,start_char:30}],requires_visual:false,can_text_only:false})
  open(sendDraft)
  act(()=>{window.dispatchEvent(new CustomEvent('paper:attach',{detail:{chatId:chat.id,items:[{id:'doc',title:'Lab'}]}}))})
  type('Summarise it')
  await act(async()=>{submit()})
  expect(sendDraft).toHaveBeenCalledOnce()
  expect(sendDraft.mock.calls[0]?.[0].input.sources_revision).toBe('e'.repeat(64))
})

const photo = () => new File(['x'],'Photo.png',{type:'image/png'})
const fileId = 'file-'+'a'.repeat(32)
const ready = {ok:true as const,file:{id:fileId,name:'Photo.png',size:1,kind:'picture' as const}}
const oneFile = {kind:'sources' as const,sources:[{kind:'attachment' as const,index:0,state:'included' as const}],requires_visual:false,can_text_only:true}

it('shows a pasted file at once and sends the waiting message when the file is ready', async () => {
  let finish!:(result:ChatFileResult)=>void
  addFile.mockReturnValueOnce(new Promise(resolve=>{finish=resolve}))
  apiChat.mockResolvedValue(oneFile)
  const sendDraft = sender()
  open(sendDraft)
  type('What is this?')
  fireEvent.paste(field(),{clipboardData:{files:[photo()],types:['Files']}})
  await screen.findByText('Reading…')
  await act(async()=>{submit()})
  expect(sendDraft).not.toHaveBeenCalled()
  await act(async()=>finish(ready))
  await waitFor(()=>expect(sendDraft).toHaveBeenCalledOnce())
  expect(sendDraft.mock.calls[0]?.[0].input).toMatchObject({text:'What is this?',attachments:[fileId]})
})

it('does not send a message that was changed while its file was read', async () => {
  let finish!:(result:ChatFileResult)=>void
  addFile.mockReturnValueOnce(new Promise(resolve=>{finish=resolve}))
  apiChat.mockResolvedValue(oneFile)
  const sendDraft = sender()
  open(sendDraft)
  type('Draft')
  await act(async()=>{void addFiles(draftStore(chat.id),[photo()])})
  await act(async()=>{submit()})
  type('Draft, still writing')
  await act(async()=>finish(ready))
  await screen.findByText(/PNG/)
  expect(sendDraft).not.toHaveBeenCalled()
})

it('cancels the waiting Enter when the account changes while reading a file', async () => {
  let finish!:(result:ChatFileResult)=>void
  addFile.mockReturnValueOnce(new Promise(resolve=>{finish=resolve}))
  apiChat.mockResolvedValue(oneFile)
  accounts=selection('one')
  const sendDraft = sender()
  const view=open(sendDraft)
  type('Draft')
  await act(async()=>{void addFiles(draftStore(chat.id),[photo()])})
  await act(async()=>{submit()})
  expect(screen.getByText(/Sends as soon/)).toBeTruthy()
  accounts=selection('two')
  view.rerender(<Composer home={false} busy={false} chat={chat} onSend={sendDraft} onStop={vi.fn()}/>)
  await act(async()=>finish(ready))
  expect(sendDraft).not.toHaveBeenCalled()
  expect(field().value).toBe('Draft')
  await act(async()=>{submit()})
  expect(sendDraft).toHaveBeenCalledOnce()
})

it('writes the reason on the file itself and sends after it is removed', async () => {
  addFile.mockResolvedValueOnce({ok:false,detail:'This PDF is protected by a password.'})
  const sendDraft = sender()
  open(sendDraft)
  type('Read it')
  await act(async()=>addFiles(draftStore(chat.id),[new File(['x'],'Locked.pdf')]))
  expect(screen.getByRole('alert').textContent).toBe('Locked.pdfThis PDF is protected by a password.')
  await act(async()=>{submit()})
  expect(sendDraft).not.toHaveBeenCalled()
  click('Remove Locked.pdf')
  await act(async()=>{submit()})
  expect(sendDraft.mock.calls[0]?.[0].input).toMatchObject({text:'Read it',attachments:[]})
})

it('keeps the same file once, saves it to Materials on request and asks for it again after a restart', async () => {
  addFile.mockResolvedValue(ready)
  apiChat.mockResolvedValue(oneFile)
  saveFile.mockResolvedValue({ok:true,id:'m1',title:'Photo.png'})
  open()
  await act(async()=>addFiles(draftStore(chat.id),[photo(),photo()]))
  expect(screen.getAllByText('Photo.png')).toHaveLength(1)
  await act(async()=>{click('Save Photo.png to Materials')})
  expect(saveFile).toHaveBeenCalledExactlyOnceWith(fileId)
  const item = {...refItem('file','new-1','Photo.png'),file:{kind:'picture' as const,size:1,state:'loading' as const}}
  expect(restoreFile(item).file).toMatchObject({state:'failed',reason:'Attach this file again.'})
})

it('closes a message above the field until something else goes wrong', async () => {
  apiChat.mockResolvedValue({kind:'sources',sources:[{kind:'mention',index:0,state:'unavailable',reason:'BB_SOURCE_NO_TEXT'}],
    requires_visual:false,can_text_only:false})
  open()
  await act(async()=>{draftStore(chat.id).edit({text:'',tokens:[],refs:[refItem('material','m','Scan')]})})
  await screen.findByText(/Scan — No readable text/)
  click('Close this message')
  expect(screen.queryByText(/No readable text/)).toBeNull()
})

const question: About = {key:'st:c-2',label:'Question 2',note:'hints until you answer',placeholder:'Ask for a hint…',studyId:'st',
  selection:{kind:'study',message_id:'made',block_id:'st',items:[{id:'c-2',label:'Question 2'}],intent:'ask'}}
function besideTest(value: Partial<Beside>, onSend = sender(), ready?: BbChatSnapshot) {
  const beside: Beside = {about:question,focus:true,used:vi.fn(),open:vi.fn(),...value}
  const tree = (current: Beside) => <BesideContext.Provider value={current}>
    <Composer home={false} busy={false} chat={ready} onSend={onSend} onStop={vi.fn()}/></BesideContext.Provider>
  const view = render(tree(beside))
  return {beside, onSend, now:(next: Partial<Beside>) => {view.rerender(tree({...beside,...next}))}}
}

it('sends the open test question with the message until it is taken off, and again with the next question', async () => {
  const {onSend, now} = besideTest({},sender(),chat)
  expect(document.activeElement).toBe(field())
  expect(field().placeholder).toBe('Ask for a hint…')
  type('What is it about?')
  await act(async()=>{submit()})
  expect(onSend.mock.calls[0]?.[0]).toMatchObject({context:{},input:{text:'What is it about?',selection:question.selection}})

  click('Ask without Question 2')
  type('Something else')
  await act(async()=>{submit()})
  expect(onSend.mock.calls[1]?.[0].input).not.toHaveProperty('selection')

  now({about:{...question,key:'st:c-3',label:'Question 3'}})
  expect(screen.getByText('Question 3')).toBeTruthy()
  now({about:{key:'st:results',label:'Your results',note:'every question',placeholder:'Ask about your mistakes…',studyId:'st'}})
  type('Where was I wrong?')
  await act(async()=>{submit()})
  expect(onSend.mock.calls[2]?.[0]).toMatchObject({context:{open_study_id:'st'}})
  expect(onSend.mock.calls[2]?.[0].input).not.toHaveProperty('selection')
})

it('keeps a pinned quote together with the open question', async () => {
  apiChat.mockResolvedValue({kind:'sources',sources:[{kind:'quote',index:0,state:'included'}],requires_visual:false,can_text_only:false})
  const {onSend} = besideTest({},sender(),chat)
  act(()=>{draftStore(chat.id).edit({text:'And this?',tokens:[],refs:[],pin:{text:'A hint',messageId:'a1',chatId:chat.id,index:0}})})
  await act(async()=>{submit()})
  await waitFor(()=>expect(onSend).toHaveBeenCalledOnce())
  expect(onSend.mock.calls[0]?.[0].input).toMatchObject({selection:question.selection,quotes:[{message_id:'a1',text:'A hint'}]})
})

it('starts a new chat beside a test with the given words and its own draft', () => {
  draftStore('new').edit({text:'A draft of Chats',tokens:[],refs:[]})
  const {beside} = besideTest({prompt:'Go through my mistakes'})
  expect(field().value).toBe('Go through my mistakes')
  expect(beside.used).toHaveBeenCalledOnce()
  expect(draftStore('new').read().current.text).toBe('A draft of Chats')
})

it('runs a SKAZ command instead of sending it to the agent, and waits with a message while the chat is compacted', async () => {
  const onSend = sender()
  const message:BbChatMessage = {id:'a',role:'assistant',seq:1,engine:'opencode',model:null,created_at:'',state:'done',failure:null,parts:[],input:null,saved_page_id:null}
  const talk:BbChatSnapshot = {...chat,messages:[message],canCompact:true}
  const at = (value:BbChatSnapshot,busy=false) => <Composer home={false} busy={busy} chat={value} onSend={onSend} onStop={vi.fn()}/>
  const view = render(at(talk))
  type('/compact')
  await act(async()=>{submit()})
  expect(apiChat).toHaveBeenCalledWith({op:'compact',chatId:chat.id})
  expect(field().value).toBe('')

  view.rerender(at({...talk,state:'answering',compacting:true},true))
  type('And at the poles?')
  expect(screen.getByText('Enter queues it — the agent reads it after compacting.')).toBeTruthy()
  type('/compact')
  await act(async()=>{submit()})
  expect(apiChat.mock.calls.filter(([request]) => request.op === 'compact')).toHaveLength(1)

  view.rerender(at({...talk,canCompact:undefined}))
  type('/compact')
  await act(async()=>{submit()})
  expect(toast).toHaveBeenLastCalledWith('This agent cannot compact a chat yet.')
  view.rerender(at({...talk,messages:[]}))
  type('/context')
  await act(async()=>{submit()})
  expect(toast).toHaveBeenLastCalledWith('The context is empty: the conversation has not started')
  type('/new')
  await act(async()=>{submit()})
  expect(go).toHaveBeenLastCalledWith('chats',{})
  expect(onSend).not.toHaveBeenCalled()
})

it('gives the words after /find to the search and opens the dossier only where there is one', async () => {
  const start = vi.fn(async () => true), dossier = vi.fn(), sort = vi.fn(), watch = vi.fn()
  const {onSend} = besideTest({find:{busy:false,start},dossier,sort,watch},sender(),chat)
  type('/find leaf shape')
  await act(async()=>{submit()})
  expect(start).toHaveBeenCalledWith('leaf shape')
  expect(field().value).toBe('')
  type('/dossier')
  await act(async()=>{submit()})
  expect(dossier).toHaveBeenCalledOnce()
  type('/sort')
  await act(async()=>{submit()})
  type('/watch')
  await act(async()=>{submit()})
  expect([sort.mock.calls.length,watch.mock.calls.length]).toEqual([1,1])
  expect(onSend).not.toHaveBeenCalled()
  cleanup()
  const elsewhere = besideTest({},sender(),chat)
  type('/dossier')
  await act(async()=>{submit()})
  expect(elsewhere.onSend).toHaveBeenCalledOnce()
})
