import { act, fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import type { BbChatMessage, BbChatResponse } from '../types'
import { AnswerFooter } from './SaveAnswer'
import { chatRequest } from './model'

vi.mock('../core', () => ({
  Icon: () => null, invalidate: vi.fn(),
  Popover: ({children}: {children: ReactNode}) => children,
  useData: () => ({data: [{title: 'Seminar'}]}),
}))
vi.mock('./model', () => ({chatRequest: vi.fn(), copyTextOfAnswers: () => 'Notes'}))
vi.mock('../wiki/data', () => ({useCatalog: () => ({rows: []})}))
vi.mock('./reference', () => ({
  AnswerActions: ({wiki}: {wiki?: (node: HTMLElement) => void}) =>
    <button type="button" onClick={e => wiki?.(e.currentTarget)}>Save</button>,
}))

it('shows only one confirmation when a saved snapshot arrives before the save reply', async () => {
  let finish!: (value: Extract<BbChatResponse, {kind:'saved'}>) => void
  vi.mocked(chatRequest).mockReturnValue(new Promise(resolve => { finish = resolve }))
  const answer: BbChatMessage = {id:'a', role:'assistant', seq:2, created_at:'2026-01-01', state:'done',
    engine:'codex', model:null, input:null, failure:null, parts:[], saved_page_id:null}
  const footer = (id: string | null) => <AnswerFooter i={1} messages={[answer]} chatId="chat"
    source="bb" answer={{...answer, saved_page_id:id}} />
  const {rerender} = render(footer(null))
  fireEvent.click(screen.getByText('Save'))
  fireEvent.click(screen.getByText('New page'))
  expect(screen.getByRole('status').textContent).toBe('Saving…')
  expect(screen.getByRole('status').querySelector('.animal-loader')).toBeTruthy()
  rerender(footer('page'))
  expect(screen.getByRole('status').querySelector('.animal-loader')).toBeNull()
  expect(screen.getAllByRole('status').map(node => node.textContent)).toEqual(['Saved to Seminar.'])
  await act(async () => finish({kind:'saved',page:{id:'page',kind:'note',title:'Seminar',warning:null}}))
  expect(screen.getByRole('status').textContent).toBe('Saved to Seminar.')
})
