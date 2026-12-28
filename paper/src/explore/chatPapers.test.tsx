import { act, renderHook, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { get, send, toast } from '../core'
import { invalidate } from '../shared/network'
import { byTurn, PaperCheck } from './ChatPapers'
import { useSearch } from './data'

vi.mock('../core', async () => ({
  get:vi.fn(), send:vi.fn(), toast:vi.fn(), invalidate:vi.fn(), report:vi.fn(), Icon:()=>null,
  useData:(await import('../shared/network')).useData,
}))
const row = {id:'run-3', query:'cycles', state:'paused' as const, checkpoint_id:'checkpoint', checkpoint_revision:4}
beforeEach(()=>{
  vi.clearAllMocks()
  invalidate('')
  vi.mocked(get).mockResolvedValue({items:[],next_id:null,next_cursor:null})
})

it.each(['app_exit','new_internal_id','needs_check','decision_model_required'])('resumes a chat search outside recent searches and hides %s', async reason => {
  vi.mocked(send).mockResolvedValue({id:row.id,state:'paused',stop_reason:reason})
  const {result} = renderHook(useSearch)
  await act(()=>result.current.run(row.query, undefined, row))
  expect(send).toHaveBeenCalledExactlyOnceWith('POST','/kb/explore/runs/run-3/continue',{checkpoint_id:'checkpoint',revision:4})
  expect(toast).toHaveBeenCalledOnce()
  expect(vi.mocked(toast).mock.calls[0]?.[0]).toMatch(/^Search paused/u)
  expect(vi.mocked(toast).mock.calls[0]?.[0]).not.toContain(reason.replaceAll('_',' '))
  if (reason==='decision_model_required') {
    expect(vi.mocked(toast).mock.calls[0]?.[2]).toBeUndefined()
  }
})

it('never starts a second search if a chat checkpoint is missing', async () => {
  const {result} = renderHook(useSearch)
  await act(()=>result.current.run(row.query, undefined, {...row,checkpoint_id:null}))
  expect(send).not.toHaveBeenCalled()
})

const candidate = {...row, chat_title:'Cycles',chat_id:'chat', search_id:'s',created_at:'2026-05-16T09:15:00Z',found:1,stop_reason:'needs_check'}

const question = (created_at:string) => ({
  created_at, id:created_at, role:'user' as const, parts:[], engine:'codex' as const,
  state:'done' as const, input:null, seq:1, model:null, saved_page_id:null, failure:null,
})

it('places a search before the next question and skips legacy rows without a search id', () => {
  const first = {id:'first', question:question('2026-05-16T09:14:00Z'),answers:[]}
  const second = {id:'second',question:question('2026-05-16T09:16:00Z'),answers:[]}
  const items = byTurn([first,second],[candidate,{...candidate,search_id:null}])
  expect(items.get('first')).toEqual([candidate])
  expect(items.has('second')).toBe(false)
  expect(byTurn([second],[candidate]).size).toBe(0)
})

it('offers Check now for a pending chat and names the chat, with a singular paper count', async () => {
  vi.mocked(get).mockResolvedValue({...off,provider:'local',local:{state:'ready'}})
  const check = vi.fn()
  render(<PaperCheck row={candidate} opened={false} disabled={false} check={check}/>)
  expect(screen.getByText('“Cycles”: 1 paper waits for a check')).toBeTruthy()
  fireEvent.click(await screen.findByRole('button',{name:'Check now'}))
  expect(check).toHaveBeenCalledOnce()
})

const off = {provider:'off',local:{state:'not_downloaded',total_bytes:3_000_000_000},openrouter_key:false}
it('offers an explicit local download or paid OpenRouter before resuming the original chat search once', async () => {
  vi.mocked(get).mockImplementation(async path=>path==='/kb/decisions'?off:{items:[],next_id:null,next_cursor:null})
  vi.mocked(send).mockResolvedValue({id:row.id,state:'done'})
  const {result} = renderHook(useSearch)
  render(<PaperCheck row={candidate} opened disabled={false}
    check={choice=>void result.current.run(row.query,undefined,row,choice)}/>)
  expect(send).not.toHaveBeenCalled()
  expect((await screen.findByRole('button',{name:/OpenRouter.*paid/i})).hasAttribute('disabled')).toBe(true)
  await act(async()=>{fireEvent.click(screen.getByRole('button',{name:/download.*local/i}))})
  expect(send).toHaveBeenCalledExactlyOnceWith('POST','/kb/explore/runs/run-3/continue',
    {checkpoint_id:'checkpoint',revision:4,decision_choice:'download_local'})
  expect(toast).not.toHaveBeenCalled()
})

it('uses the cloud selection only when the user chooses it and a key is present', async () => {
  vi.mocked(get).mockResolvedValue({...off,openrouter_key:true})
  const check = vi.fn()
  render(<PaperCheck row={candidate} opened disabled={false} check={check}/>)
  expect(check).not.toHaveBeenCalled()
  fireEvent.click(await screen.findByRole('button',{name:/OpenRouter.*paid/i}))
  expect(check).toHaveBeenCalledExactlyOnceWith('openrouter_jev')
})

it('shows three papers at first and opens all ten from their titles', async () => {
  const papers = Array.from({length:10},(_,i)=>({id:String(i),title:'Article '+(i+1),abstract:'Abstract '+(i+1),
    authors:[],publication:{year:2026},locations:[],access:{publisher_url:'https://example.com/paper/'+i}}))
  vi.mocked(get).mockImplementation(async path=>path==='/kb/decisions'?off:{
    items:papers.map(work=>({work})),next_cursor:null,
  })
  render(<PaperCheck row={{...candidate,found:10}} opened disabled={false} check={vi.fn()}/>)
  expect(await screen.findAllByRole('button',{name:/^Article /})).toHaveLength(3)
  fireEvent.click(screen.getByRole('button',{name:'Show all 10'}))
  for(const work of papers) {
    fireEvent.click(screen.getByRole('button',{name:work.title}))
    expect(screen.getByText(work.abstract)).toBeTruthy()
  }
  fireEvent.click(screen.getByRole('button',{name:'Show less'}))
  expect(screen.getAllByRole('button',{name:/^Article /})).toHaveLength(3)
})
