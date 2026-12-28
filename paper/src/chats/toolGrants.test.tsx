import type { ReactNode } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { WebGrant } from './controls'
import { Requests } from './decisions'
import { capability } from './model'
import { get, invalidate, send } from '../core'

vi.mock('./model', () => ({ chatPath: (id:string) => '/chats/' + id, capability: vi.fn() }))
vi.mock('../core',async () => {
  const { useData, invalidate } = await import('../shared/network')
  return { useData, invalidate, Icon:()=>null, Popover:({children}:{children:ReactNode})=><div>{children}</div>,
    get:vi.fn(), send:vi.fn(), mark:vi.fn(), toast:vi.fn(), report:vi.fn() }
})
afterEach(() => vi.resetAllMocks())
const shield = 'Tool permissions in this chat'
const show = () => screen.getByRole('button',{name:shield})

it('refreshes after a decision, keeps Ask again on failure, clears Web too and isolates another chat', async () => {
  let web = true
  let count = 0
  let fail = true
  vi.mocked(get).mockImplementation(async path => ({allowed:web && path.includes('/A/')}))
  vi.mocked(capability).mockImplementation(async request => {
    if(request.op==='toolGrants.list') {return {kind:'toolGrants',nativeCount:request.chatId==='A'?count:0,productCount:0}}
    if(request.op!=='toolGrants.clear') {throw new Error('Unexpected')}
    if(fail) {throw new Error('Failed')}
    web = false
    count = 0
    return {kind:'ok'}
  })
  const {rerender} = render(<WebGrant id="A"/>)
  await screen.findByText('Web allowed')
  count = 3
  invalidate('chats')
  await waitFor(()=>expect(show().textContent).toBe('3'))
  fireEvent.click(show())
  fireEvent.click(screen.getByRole('button',{name:'Ask again'}))
  await screen.findByRole('alert')
  fail = false
  fireEvent.click(screen.getByRole('button',{name:'Ask again'}))
  await waitFor(()=>expect(screen.queryByText('Web allowed')).toBeNull())
  expect(capability).toHaveBeenCalledWith({op:'toolGrants.clear',chatId:'A'})
  await waitFor(()=>expect(screen.queryByRole('button',{name:shield})).toBeNull())
  count = 1
  invalidate('chats')
  await waitFor(()=>expect(show().textContent).toBe('1'))
  fireEvent.click(show())
  rerender(<WebGrant id="B"/>)
  expect(screen.queryByText('Ask again')).toBeNull()
  expect(screen.queryByRole('button',{name:shield})).toBeNull()
  await waitFor(()=>expect(capability).toHaveBeenCalledWith({op:'toolGrants.list',chatId:'B'}))
  expect(capability).not.toHaveBeenCalledWith({op:'toolGrants.clear',chatId:'B'})
})

it('still exposes reset on list errors and preserves individual Web revocation', async () => {
  const previous = document.documentElement.lang
  document.documentElement.lang = 'ru'
  try {
    let web = true
    vi.mocked(get).mockImplementation(async () => ({allowed:web}))
    vi.mocked(send).mockImplementation(async () => {web=false})
    vi.mocked(capability).mockRejectedValue(new Error('Unavailable'))
    render(<WebGrant id="C"/>)
    fireEvent.click(await screen.findByText('Web allowed'))
    fireEvent.click(screen.getByRole('button',{name:'Stop allowing'}))
    await waitFor(()=>expect(screen.queryByText('Web allowed')).toBeNull())
    expect(send).toHaveBeenCalledWith('DELETE','/chats/C/web-search')
    fireEvent.click(screen.getByRole('button',{name:'Разрешения инструментов в этом чате'}))
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button',{name:'Спрашивать снова'}))
    await screen.findByText(/Не удалось сбросить/)
    expect(capability).toHaveBeenCalledWith({op:'toolGrants.clear',chatId:'C'})
  } finally {document.documentElement.lang=previous}
})

it.each(['ru','en'])('integrates both permission levels with the live counters, original query and Web reset (%s)', async lang => {
  const previous = document.documentElement.lang
  document.documentElement.lang = lang
  try {
    let nativeCount = 0
    let productCount = 0
    vi.mocked(get).mockImplementation(async () => ({allowed:productCount > 0}))
    vi.mocked(capability).mockImplementation(async request => {
      switch(request.op) {
        case 'toolGrants.list': return {kind:'toolGrants',nativeCount,productCount}
        case 'toolGrants.clear': nativeCount=0; productCount=0; break
        case 'interactions.resolve': nativeCount++; break
        case 'product.decide': productCount++; break
        default: throw new Error('Unexpected')
      }
      return {kind:'ok'}
    })
    const {container} = render(<><WebGrant id="D"/>
      <Requests agent="Codex" chatId="D" onDecision={vi.fn()} decisions={{resolved:[],native:[{
        id:'1',kind:'approval',subject:'tool_use',detail:'skaz_web_search',reason:'Web search requires separate permission in SKAZ.',
        note:'First exact query',itemId:null,messageId:'m',decisions:['allow_once','allow_chat','deny'],
      },{
        id:'2',kind:'approval',subject:'tool_use',detail:'Calendar · Lookup',
        reason:'The agent needs permission to request this action. SKAZ checks the destination and data separately.',
        note:'This step only lets the agent ask SKAZ. A matching chat permission may already exist.',
        itemId:null,messageId:'m',decisions:['allow_once','allow_chat','deny'],
      }],product:[{
        id:'1',kind:'web_search',title:'Search the web?',detail:'First exact query',status:'pending',effect:null,
        decisions:['allow','allow_chat','deny'],undoable:false,
      }]}}/></>)
    const getChoices = () => [...container.querySelectorAll<HTMLButtonElement>('[data-decision=chat]')]
    const shield = container.querySelector<HTMLButtonElement>('.chat-grants')!
    const cards = [...container.querySelectorAll('.perm')]
    expect(cards[0]?.textContent).toContain('First exact query')
    expect(cards[0]?.textContent).not.toContain('skaz_web_search')
    expect(cards[0]?.querySelector('.perm__title')?.textContent).toBe(lang==='ru'?'Разрешить запрос на поиск в интернете?':'Allow a web search request?')
    expect(cards[1]?.textContent).toContain('Calendar · Lookup')
    expect(cards[1]?.textContent).toContain(lang==='ru'?'получателя':'destination')
    expect(cards[1]?.textContent).toContain(lang==='ru'?'уже':'already')
    for(const row of cards.slice(0,2)) {expect(row.textContent?.match(/SKAZ/g)).toHaveLength(1)}
    fireEvent.click(getChoices()[0]!)
    await waitFor(()=>expect(shield.textContent).toBe('1'))
    expect(screen.queryByText('Web allowed')).toBeNull()
    fireEvent.click(getChoices()[1]!)
    await waitFor(()=>expect(shield.textContent).toBe('2'))
    await screen.findByText('Web allowed')
    fireEvent.click(shield)
    fireEvent.click(screen.getByRole('button',{name:lang==='ru'?'Спрашивать снова':'Ask again'}))
    await waitFor(()=>expect(shield.textContent).toBe(''))
    expect(screen.queryByText('Web allowed')).toBeNull()
    expect(getChoices()).toHaveLength(1)
  } finally {document.documentElement.lang=previous}
})
