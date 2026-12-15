import { act, renderHook, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { send, toast } from '../core'
import { byTurn, PaperCheck } from './ChatPapers'
import { useSearch } from './data'

vi.mock('../core', () => ({
  send:vi.fn(), toast:vi.fn(), invalidate:vi.fn(), report:vi.fn(), useData:()=>({reload:vi.fn()}),
}))
const row = {id:'run-3', query:'cycles', state:'paused' as const, checkpoint_id:'checkpoint', checkpoint_revision:4}
beforeEach(()=>vi.clearAllMocks())

it.each(['app_exit','new_internal_id','needs_check','decision_model_required'])('resumes a chat search outside recent searches and hides %s', async reason => {
  vi.mocked(send).mockResolvedValue({state:'paused',stop_reason:reason})
  const {result} = renderHook(useSearch)
  await act(()=>result.current.run(row.query, undefined, row))
  expect(send).toHaveBeenCalledExactlyOnceWith('POST','/kb/explore/runs/run-3/continue',{checkpoint_id:'checkpoint',revision:4})
  expect(toast).toHaveBeenCalledOnce()
  expect(vi.mocked(toast).mock.calls[0]?.[0]).toMatch(/^Search paused/u)
  expect(vi.mocked(toast).mock.calls[0]?.[0]).not.toContain(reason.replaceAll('_',' '))
  if (reason==='decision_model_required') {
    expect(vi.mocked(toast).mock.calls[0]?.[2]?.label).toBe('Settings')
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

it('offers Check now for a pending chat and names the chat, with a singular paper count', () => {
  const check = vi.fn()
  render(<PaperCheck row={candidate} opened={false} disabled={false} check={check}/>)
  expect(screen.getByText('“Cycles”: 1 paper waits for a check')).toBeTruthy()
  fireEvent.click(screen.getByRole('button',{name:'Check now'}))
  expect(check).toHaveBeenCalledOnce()
})
