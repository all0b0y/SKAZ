import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { toast as showToast } from '../core'
import { ChangeDialog, ExportDialog, Overview } from './dialogs'
import type { Entry } from './model'
import { exportConversation } from './model'
import { canvasIdentity, exportedCanvasText, forgetCanvas } from './canvas/state'
import { CanvasPreferences, removePreferences } from './canvas/preferences'
import { CanvasReader, prepareView } from './canvas/document'
import { dropDraft } from '../composer/drafts'
import { openReader } from '../core'

const { bbChat, toast, report, saveTextFile } = vi.hoisted(() => ({
  bbChat: vi.fn(), toast: vi.fn<typeof showToast>(), report: vi.fn(), saveTextFile: vi.fn(),
}))
vi.mock('../core', () => ({
  api: { bbChat, saveTextFile }, toast, report, invalidate: vi.fn(), go: vi.fn(),
  Icon: () => null, openReader: vi.fn(), Aside: ({children}: {children:ReactNode}) => children,
  useData: () => ({data:{items:[{id:'file-id',title:'Lecture notes'}]}}),
  Dialog: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
}))
vi.mock('./answer', () => ({ citationList: () => new Map() }))
vi.mock(import('./canvas/state'), async original => ({
  ...await original(), exportedCanvasText: vi.fn(), forgetCanvas: vi.fn(),
}))
vi.mock('../composer/drafts', () => ({ dropDraft: vi.fn() }))

const entry = (id: string, archived = false): Entry => ({
  id, title: id, archived, engine: 'codex', model: null, effort: null, created_at: '', updated_at: '',
  state: 'idle', pinned: false, unread: false, recording_material_id: null, last_preview: '', folder_ids: [],
})
const refused = { kind: 'error', code: 'BB_DELETE_UNAVAILABLE', message: 'Engine unavailable.' }
const confirmed = (chatId: string) => ({ op: 'deleteArchived', chatId, confirmed: true })
const removed = vi.fn()
function Confirm({ rows }: { rows: Array<Entry> }) {
  const [open, setOpen] = useState(true)
  return open ? <ChangeDialog kind="delete" rows={rows} onClose={() => setOpen(false)}/> : null
}
function submit(...rows: Array<Entry>) {
  window.addEventListener('paper:chats-removed', removed)
  render(<Confirm rows={rows} />)
  fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }))
}
afterEach(() => {
  window.removeEventListener('paper:chats-removed', removed)
  removePreferences('prior')
  vi.resetAllMocks()
})

it('closes after archiving and retries just the failed deletion without archiving again', async () => {
  bbChat.mockResolvedValueOnce({ kind:'done' }).mockResolvedValueOnce(refused).mockResolvedValue({ kind:'done' })
  submit(entry('one'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(removed).not.toHaveBeenCalled()
  expect(toast).toHaveBeenCalledWith('Moved to Archive. Couldn’t delete it: Engine unavailable.', 'error',
    expect.objectContaining({ label: 'Try again' }))
  await toast.mock.calls[0]?.[2]?.onClick()
  expect(bbChat.mock.calls).toEqual([[{ op:'archive', chatId:'one' }], [confirmed('one')], [confirmed('one')]])
  expect(removed.mock.calls[0]?.[0].detail).toEqual(['one'])
})

it('forgets drafts and canvas choices only for the deleted segments confirmed by the service', async () => {
  bbChat.mockResolvedValueOnce({kind:'done',chainIds:['parent','leaf']})
  submit(entry('leaf',true))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(new Set(removed.mock.calls[0]?.[0].detail)).toEqual(new Set(['parent','leaf']))
  expect(vi.mocked(dropDraft).mock.calls).toEqual([['leaf'],['parent']])
  expect(vi.mocked(forgetCanvas).mock.calls).toEqual([['leaf'],['parent']])
})

it('exports only the verified current canvas view from a previous provider, preserving the original', async () => {
  bbChat.mockResolvedValue({kind:'export',content:'Value 2',format:'text',file_name:'out.txt',
    canvasTurns:[{chatId:'original',turnId:'result'}]})
  vi.mocked(exportedCanvasText).mockReturnValue([{turnId:'result',index:0,text:'Value 8'},
    {turnId:'unrelated',index:0,text:'Unrelated'}])
  const changed = await exportConversation(entry('leaf'),'text')
  expect(exportedCanvasText).toHaveBeenCalledWith('original')
  expect(changed.content).toBe('Value 2\n\nCurrent canvas views\n\nValue 8')
  expect((await exportConversation(entry('leaf'),'text',false)).content).toBe('Value 2')
  expect((await exportConversation(entry('leaf'),'quotes')).content).toBe('Value 2')
})

function savedView() {
  const chatId='prior', turnId='result'
  const body=JSON.stringify({updateDataModel:{path:'/',value:{gain:2}}})+'\n'+JSON.stringify({updateComponents:{components:[
    {component:'Column',id:'root',children:['sl','stat']},
    {component:'Slider',id:'sl',label:'Gain',value:{'@path':'/gain'},unit:'dB',min:0,max:10},
    {component:'Stat',id:'stat',label:'Factor',value:{'@call':'format',args:{template:'{gain}x'}}},
  ]}})
  const doc=new CanvasReader().read(body,true)
  const preferences=new CanvasPreferences(chatId,canvasIdentity({chatId,turnId},0))
  prepareView(doc,{edits:new Map(),views:new Map(),preferences}).edit('sl',8)
  vi.mocked(exportedCanvasText).mockReturnValue([])
  const file={kind:'export',format:'markdown',file_name:'out.md',content:'Original 2x · https://example.org',
    canvasTurns:[{chatId,turnId}]}
  const old={id:turnId,bbOriginChatId:chatId,role:'assistant',state:'done',seq:2,
    parts:[{type:'text',text:'~~~skaz-canvas\n'+body+'\n~~~'}]}
  return {file,old,entry:{...entry('leaf'),chainIds:[chatId,'leaf']}}
}

it('CH-66 loads a verified older page after restart and appends the view without changing the original',async()=>{
  const saved=savedView()
  const before={anchorSeq:9,anchorId:'later'}
  bbChat.mockResolvedValueOnce(saved.file)
    .mockResolvedValueOnce({kind:'snapshot',chat:{id:'leaf',messages:[]},older:before})
    .mockResolvedValueOnce({kind:'snapshot',chat:{id:'leaf',messages:[saved.old]},older:null})
  await act(async()=>{
    const file=await exportConversation(saved.entry,'markdown')
    expect(file.content).toContain(saved.file.content+'\n\n## Current canvas views')
    expect(file.content).toContain('8x')
    expect(file.content).toContain('dB')
    expect(file.content).not.toContain('skaz-canvas')
  })
  expect(bbChat).toHaveBeenLastCalledWith({op:'snapshot',chatId:'leaf',before})
})

it('CH-66 warns on a missing view and requires an explicit original-only export before writing',async()=>{
  const saved=savedView()
  bbChat.mockResolvedValueOnce(saved.file)
    .mockResolvedValueOnce({kind:'snapshot',chat:{id:'leaf',messages:[]},older:null})
    .mockResolvedValueOnce(saved.file)
  saveTextFile.mockResolvedValue({saved:true})
  const close=vi.fn()
  render(<ExportDialog entry={saved.entry} onClose={close}/>)
  fireEvent.click(screen.getByRole('button',{name:'Download'}))
  expect((await screen.findByRole('alert')).textContent).toMatch(/could not be restored/u)
  expect(saveTextFile).not.toHaveBeenCalled()
  expect(close).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(screen.getByRole('button',{name:'Download'}))
  await waitFor(()=>expect(close).toHaveBeenCalledOnce())
  expect(saveTextFile).toHaveBeenCalledWith({suggested_name:'out.md',text:saved.file.content})
})

it('CH-66 ignores a late export when the dialog was cancelled',async()=>{
  const saved=savedView()
  const close=vi.fn()
  bbChat.mockResolvedValue(saved.file)
  render(<ExportDialog entry={saved.entry} onClose={close}/>)
  await act(async()=>{
    fireEvent.click(screen.getByRole('button',{name:'Download'}))
    fireEvent.click(screen.getByRole('button',{name:'Cancel'}))
  })
  expect(close).toHaveBeenCalledOnce()
  expect(saveTextFile).not.toHaveBeenCalled()
  expect(bbChat).toHaveBeenCalledTimes(1)
})

it('opens attached, mentioned and quoted material by ID in the read-only overview', () => {
  const value = entry('chat',true)
  render(<Overview loading={false} onClose={vi.fn()} conversation={{kind:'snapshot',source:'bb',older:null,
    archived:true, chat:{...value,cursor:1,messages:[{id:'q',role:'user',seq:1,engine:'codex',model:null,
      saved_page_id:null,created_at:'',state:'done',failure:null,parts:[],input:{text:'',attachments:['file-id'],
        mentions:[{type:'page',id:'page-id',title:'Wiki page'}],quotes:[{source:'material',id:'other',seg:12,text:'An excerpt'}],
        selection:{kind:'text',message_id:'answer',text:'A picked phrase',intent:'explain'}}}]}}}/>)
  expect(screen.queryByRole('button',{name:'Edit'})).toBeNull()
  fireEvent.click(screen.getByText('Lecture notes'))
  expect(openReader).toHaveBeenCalledWith('material','file-id')
  fireEvent.click(screen.getByText('Wiki page'))
  expect(openReader).toHaveBeenCalledWith('wiki','page-id')
  fireEvent.click(screen.getByText('An excerpt'))
  expect(openReader).toHaveBeenCalledWith('material','other',12)
  const show = vi.fn()
  window.addEventListener('paper:pin-show',event => {show(event.detail.messageId)},{once:true})
  fireEvent.click(screen.getByText('A picked phrase'))
  expect(show).toHaveBeenCalledExactlyOnceWith('answer')
})

it('lists a file given straight to the chat by its name, without opening it as a material', () => {
  const id = 'file-' + 'a'.repeat(32)
  render(<Overview loading={false} onClose={vi.fn()} conversation={{kind:'snapshot',source:'bb',older:null,
    archived:true, chat:{...entry('chat',true),cursor:1,messages:[{id:'q',role:'user',seq:1,engine:'codex',model:null,
      saved_page_id:null,created_at:'',state:'done',failure:null,parts:[],bbFiles:[{id,name:'IMG_2041.png'}],
      input:{text:'',attachments:[id],mentions:[],quotes:[]}}]}}}/>)
  vi.mocked(openReader).mockClear()
  fireEvent.click(screen.getByText('IMG_2041.png'))
  expect(openReader).not.toHaveBeenCalled()
  expect(screen.getByRole('button',{name:'Save IMG_2041.png to Materials'})).toBeTruthy()
  expect(screen.queryByText(/Unavailable file/)).toBeNull()
})

it('stops a batch, reporting only completed deletions and retrying only the archived row', async () => {
  bbChat.mockResolvedValueOnce({ kind:'done' }).mockResolvedValueOnce(refused).mockResolvedValue({ kind:'done' })
  submit(entry('first', true), entry('second', true), entry('third', true))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(removed.mock.calls[0]?.[0].detail).toEqual(['first'])
  expect(toast).toHaveBeenCalledWith(expect.stringContaining('Deleted 1 of 3 chats.'), 'error',
    expect.objectContaining({ label: 'Try again' }))
  await toast.mock.calls[0]?.[2]?.onClick()
  expect(bbChat.mock.calls).toEqual([[confirmed('first')], [confirmed('second')], [confirmed('second')]])
  expect(removed.mock.calls[1]?.[0].detail).toEqual(['second'])
})

it('keeps the confirmation open on archive failure and offers no delete-only retry', async () => {
  bbChat.mockResolvedValue(refused)
  submit(entry('busy'))
  await waitFor(() => expect(report).toHaveBeenCalledOnce())
  expect(screen.getByRole('dialog')).toBeTruthy()
  expect(toast).not.toHaveBeenCalled()
  expect(bbChat.mock.calls).toEqual([[{ op:'archive', chatId:'busy' }]])
})
