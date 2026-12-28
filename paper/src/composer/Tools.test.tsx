import type { ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render, fireEvent, waitFor, cleanup } from '@testing-library/react'
import ToolsSettings from '../settings/Tools'
import { Slash, Tools } from './Tools'
import { ToolSetup, toolSetup } from './ToolSetup'

const session = vi.hoisted(() => ({
  report:vi.fn(), go:vi.fn(), check:vi.fn(), patch:vi.fn(), query:'skills',
  skills:[] as Array<object>, mcp:[] as Array<object>, bb:[] as Array<object>,
}))
vi.mock('../shared/state', () => ({useLook:()=>({motion:'calm'})}))
vi.mock('../core', async () => ({
  Icon:(await import('../shared/icons')).Icon, Popover:({children}:{children:ReactNode}) => <div>{children}</div>,
  Dialog:({children}:{children:ReactNode}) => <div>{children}</div>,
  report:session.report, go:session.go, send:session.patch, toast:vi.fn(), invalidate:vi.fn(), get:vi.fn(),
  useData:(k?:string) => ({data:k === 'settings:skills' ? {mcp:session.mcp,skills:session.skills}
    : k?.startsWith('settings:skills:bb:') ? session.bb : undefined, loading:false}),
  useRoute:() => ({p:{tt:session.query}}), api:{checkToolSource:session.check,connectToolSource:vi.fn()},
}))
vi.mock('./reference.js', () => ({fitHeight:vi.fn(),animateDetails:vi.fn()}))

beforeEach(() => {
  vi.stubGlobal('ResizeObserver',class { observe() {} disconnect() {} })
  session.query = 'skills'
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  session.skills = []
  session.mcp = []
  session.bb = []
})

it('sends exactly the entered local path and treats a declined native dialog as cancellation', async () => {
  session.check.mockResolvedValue({ok:false,status:499,detail:'Cancelled.'})
  const screen = render(<ToolsSettings/>)
  fireEvent.click(screen.getByText('Add skill'))
  fireEvent.change(screen.getByPlaceholderText('~/skills/exam-planner'),{target:{value:'/tmp/Папка QA/SKILL.md'}})
  fireEvent.click(screen.getByText('Add'))
  await waitFor(() => expect(session.check).toHaveBeenCalledWith('skill','/tmp/Папка QA/SKILL.md'))
  fireEvent.click(screen.getByText('Choose SKILL.md…'))
  await waitFor(() => expect(session.check).toHaveBeenCalledWith('skill',null))
  expect(session.report).not.toHaveBeenCalled()
})

it('explains unavailable refresh and can revoke exact grants without enabling the connection', async () => {
  session.query = 'mcp'
  session.mcp = [{id:'qa',name:'QA',kind:'mcp',active:false,tools:[]}]
  const screen = render(<ToolsSettings/>)
  fireEvent.click(screen.getByText('0 tools'))
  expect(screen.getByText('Refresh tools').hasAttribute('disabled')).toBe(true)
  fireEvent.click(screen.getByText('Revoke permissions in all chats'))
  await waitFor(() => expect(session.patch).toHaveBeenCalledWith('PATCH','/kb/settings/tools/qa',{revoke:true}))
})

it.each([false, true])('CH-18 uses the same skill availability in Tools and slash (enabled %s)', enabled => {
  session.bb = [{id:'guide',scope:'plugin',name:'Study guide',enabled,command:'/guide',providers:['codex']}]
  const insert = vi.fn()
  const props = {anchor:document.body,chatId:'chat',insert,close:vi.fn()}
  const screen = render(<Tools {...props}/>)
  for (const [key, icon] of [['Arrow up','arrow-up'],['Arrow down','arrow-down'],['Enter','corner-down-left']] as const) {
    expect(screen.getByLabelText(key).querySelector('use')?.getAttribute('href')).toBe('#i-'+icon)
  }
  fireEvent.click(screen.getByText('Study guide'))
  const use = screen.getByRole('button',{name:'Use /guide'})
  expect(use.hasAttribute('disabled')).toBe(!enabled)
  fireEvent.click(use)
  expect(insert).toHaveBeenCalledTimes(enabled ? 1 : 0)
  screen.unmount()
  const field = document.createElement('textarea')
  const slash = render(<Slash {...props} field={field} query="" own={[]} run={vi.fn()}/>)
  expect(!!slash.queryByRole('option')).toBe(enabled)
  if (enabled) {
    const option = slash.getByRole('option')
    expect(option.querySelector('kbd[aria-hidden=true] use')?.getAttribute('href')).toBe('#i-corner-down-left')
  }
  fireEvent.keyDown(field,{key:'Enter'})
  expect(insert).toHaveBeenCalledTimes(enabled ? 2 : 0)
})

it('offers SKAZ’s commands before the skills and runs them instead of typing them', () => {
  session.bb = [{id:'compare',scope:'plugin',name:'Compare',description:'Two papers',enabled:true,command:'/compare',providers:[]},
    {id:'own',scope:'plugin',name:'Other compact',enabled:true,command:'/compact',providers:[]}]
  const insert = vi.fn()
  const run = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
  const field = document.createElement('textarea')
  const slash = render(<Slash anchor={document.body} chatId="chat" insert={insert} close={vi.fn()} field={field} query="com"
    own={['/compact','/context','/new']} run={run}/>)
  expect(slash.getAllByRole('option').map(option => option.dataset.cmd)).toEqual(['/compact','/compare'])
  expect(Array.from(slash.container.querySelectorAll('.pop__sec'),section => section.textContent)).toEqual(['Commands','Skills'])
  fireEvent.keyDown(field,{key:'Enter'})
  expect(run.mock.calls).toEqual([['/compact']])
  fireEvent.keyDown(field,{key:'ArrowDown'})
  fireEvent.keyDown(field,{key:'Enter'})
  expect(insert.mock.calls).toEqual([['/compare']])
  slash.unmount()
  session.bb = []
  const alone = render(<Slash anchor={document.body} chatId="chat" insert={insert} close={vi.fn()} field={field} query=""
    own={['/context','/new']} run={run}/>)
  expect(alone.getAllByRole('option').map(option => option.dataset.cmd)).toEqual(['/context','/new'])
  expect(alone.queryByText('Skills')).toBeNull()
})

it('combines one SKAZ setting while keeping independent provider skills read-only and distinct', () => {
  session.skills = [{kind:'skill',name:'Humanizer',id:'humanizer',built_in:true,active:true}]
  session.bb = [{id:'p1',scope:'plugin',name:'humanizer',enabled:true,command:null,providers:[],skazSetting:'humanizer'},
    {id:'p2',scope:'plugin',name:'humanizer',enabled:null,command:null,providers:['codex']}]
  const screen = render(<Tools anchor={document.body} chatId="chat" insert={vi.fn()} close={vi.fn()}/>)
  const names = Array.from(screen.container.querySelectorAll('.s9__row b'),r => r.textContent)
  expect(names).toEqual(['Humanizer','humanizer'])
  fireEvent.click(screen.getByText('humanizer'))
  expect(screen.getByText(/Read-only in SKAZ/)).toBeTruthy()
  expect(screen.queryByText('Edit in Settings')).toBeNull()
  fireEvent.click(screen.getByLabelText('Back to skills'))
  fireEvent.click(screen.getByText('Humanizer'))
  fireEvent.click(screen.getByText('Edit in Settings'))
  expect(session.go).toHaveBeenCalledWith('settings',{tab:'skills',tt:'skills',row:'humanizer'})
})

it('finds a tool by function, leaves spaces to the search input and opens the exact connection', () => {
  session.mcp = [{id:'ext-123',name:'Real notes',alias:'Work',kind:'mcp',active:true,
    tools:[{name:'one',description:'Save written notes'}]}]
  const screen = render(<Tools anchor={document.body} chatId="chat" insert={vi.fn()} close={vi.fn()}/>)
  const search = screen.getByLabelText('Find a tool')
  const row = screen.getByText('Work').closest('.s9__row')
  if (row) {Object.defineProperty(row,'scrollIntoView',{value:vi.fn()})}
  expect(fireEvent.keyDown(search,{key:' '})).toBe(true)
  for (const value of ['Save written','real notes','work']) {
    fireEvent.change(search,{target:{value}})
    expect(screen.getByText('Work')).toBeTruthy()
  }
  fireEvent.click(screen.getByText('Work'))
  fireEvent.click(screen.getByText('Edit in Settings'))
  expect(session.go).toHaveBeenCalledWith('settings',{tab:'skills',tt:'mcp',row:'tool-ext-123'})
})

it('routes an explicit setup request to a manual review without submitting a supplied path', () => {
  expect(toolSetup('Как выключить Humanizer?')).toBeNull()
  expect(toolSetup('Запомни, мне нравится Humanizer')).toBeNull()
  expect(toolSetup('Please disable Humanizer')?.route.row).toBe('humanizer')
  expect(toolSetup('Установи навык')?.route.setup).toBe('skill')
  const screen = render(<ToolSetup text="Подключи MCP https://app.example/?key=secret"/>)
  fireEvent.click(screen.getByText('Add MCP'))
  expect(session.go).toHaveBeenCalledWith('settings',{tab:'skills',tt:'mcp',row:'connections',setup:'mcp'})
  expect(session.check).not.toHaveBeenCalled()
  // The composer explains both ways. Under a sent request only the agent's own card speaks.
  expect(screen.getByRole('status').textContent).toContain('The agent can add it from a link you send.')
  screen.rerender(<ToolSetup sent text="Подключи MCP https://app.example/"/>)
  expect(screen.queryByRole('status')).toBeNull()
  screen.rerender(<ToolSetup sent text="Удали навык Заметки"/>)
  expect(screen.getByRole('status').textContent).toContain('Review this change in Settings.')
})
