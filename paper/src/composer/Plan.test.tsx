import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { AgentPlan } from '../types'
import { Plan, usePlan } from './Plan'
import { draftStore } from './drafts'

vi.mock('../core', () => ({ Icon: () => null, toast: vi.fn() }))

const plan: AgentPlan = {
  agent: 'codex', turnId: 'first', sourceSeq: 7, updated_at: 123,
  steps: [
    { text: 'Read', status: 'completed' },
    { text: 'Compare', status: 'in_progress' },
    { text: 'Summarize', status: 'pending' },
  ],
}

function Editor({ value, busy = true, stopped = false, chatId }: { value?: AgentPlan; busy?: boolean; stopped?: boolean; chatId?:string }) {
  const edits = usePlan(value, busy,chatId ? draftStore(chatId) : undefined)
  return <>
    {value && <Plan plan={value} rows={edits.rows} set={edits.set} busy={busy} waiting={false} stopped={stopped} />}
    <output>{edits.message}</output>
  </>
}

function editLast() {
  fireEvent.click(screen.getByRole('button', { name: /^Plan,/ }))
  fireEvent.click(screen.getByLabelText('Reword step 3'))
  const input = screen.getByLabelText('Step 3')
  fireEvent.change(input, { target: { value: 'Write an abstract' } })
  fireEvent.keyDown(input, { key: 'Enter' })
}

it('keeps the failed step and its neighbours, with a visible failure label', () => {
  const failed: AgentPlan = { ...plan, steps: plan.steps.map(step =>
    step.status === 'in_progress' ? { ...step, status: 'failed' } : step) }
  const { container } = render(<Editor value={failed} />)
  fireEvent.click(screen.getByRole('button', { name: /^Plan,/ }))
  expect([...container.querySelectorAll('.pl53-t')].map(row => row.textContent)).toEqual(['Read', 'Compare', 'Summarize'])
  expect(container.querySelector('.pl53-r[data-st=failed]')?.textContent).toContain('failed')
  expect(screen.queryByLabelText('Reword step 2')).toBeNull()
  expect(screen.getByLabelText('Reword step 3')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Plan, 3 of 3' }).textContent).toContain('Summarize')
})

it('keeps a failed step in its original position when another step is being edited', () => {
  const value: AgentPlan = { ...plan, steps: [
    { text: 'Read', status: 'pending' }, { text: 'Compare', status: 'failed' }, { text: 'Summarize', status: 'pending' },
  ] }
  const { rerender, container } = render(<Editor value={value} />)
  editLast()
  rerender(<Editor value={{ ...value, sourceSeq: 8 }} />)
  expect([...container.querySelectorAll('.pl53-t')].map(row => row.textContent)).toEqual(['Read', 'Compare', 'Write an abstract'])
})

it('keeps a fully completed plan done and does not offer edits', () => {
  const complete: AgentPlan = { ...plan, ended: true, steps: plan.steps.map(step => ({ ...step, status: 'completed' })) }
  render(<Editor value={complete} busy={false} />)
  fireEvent.click(screen.getByRole('button', { name: 'Plan, done · 3 of 3' }))
  expect(screen.queryByText('Add a step')).toBeNull()
  expect(screen.queryByLabelText(/Reword step/)).toBeNull()
})

it.each([false, true])('marks a finished turn as ended even with an open step (cancelled %s)', stopped => {
  const { container } = render(<Editor value={plan} stopped={stopped} busy={false} />)
  expect(screen.getByRole('button', { name: 'Plan, ended · 1 of 3 done' })).toBeTruthy()
  expect(container.querySelector('[data-st=run], [data-st=wait]')).toBeNull()
  expect(container.querySelectorAll('.pl53-r[data-st=done]')).toHaveLength(1)
  expect(container.querySelector('.pl53-strip .cur')?.textContent).toBe('')
  expect(!!screen.queryByLabelText('Reword step 3')).toBe(!stopped)
})

it('keeps reordering pending steps and rebasing their edits within one turn', () => {
  const value: AgentPlan = { ...plan, steps: [...plan.steps, { text: 'Verify', status: 'pending' }] }
  const { rerender, container } = render(<Editor value={value} />)
  editLast()
  fireEvent.keyDown(screen.getByLabelText('Reword step 4'), { altKey: true, key: 'ArrowUp' })
  rerender(<Editor value={{ ...value, sourceSeq: 8 }} />)
  expect(container.querySelector('output')?.textContent).toContain('Move step 4 "Verify" after "Compare"')
  expect(container.querySelector('output')?.textContent).toContain('Reword step 3 "Summarize" to "Write an abstract"')
})

it.each(['new turn', 'no plan', 'ended'] as const)('does not carry unsent changes into another send (%s)', transition => {
  const { rerender, container } = render(<Editor value={plan} />)
  editLast()
  expect(container.querySelector('output')?.textContent).toContain('Write an abstract')
  const next = transition === 'new turn' ? { ...plan, turnId: 'next' } :
    transition === 'ended' ? { ...plan, ended: true } : undefined
  rerender(<Editor value={next} busy={transition !== 'ended'} />)
  expect(container.querySelector('output')?.textContent).toBe('')
  rerender(<Editor value={plan} />)
  expect(container.querySelector('output')?.textContent).toBe('')
})

it('CH-22 restores the same plan version across chat switches, never submitting changes against another turn', () => {
  const first = render(<Editor value={plan} chatId="plan-chat"/>)
  editLast()
  first.unmount()
  const back = render(<Editor value={{...plan,sourceSeq:8}} chatId="plan-chat"/>)
  expect(back.container.querySelector('output')?.textContent).toContain('Write an abstract')
  back.rerender(<Editor value={{...plan,turnId:'different'}} chatId="plan-chat"/>)
  expect(back.container.querySelector('output')?.textContent).toBe('')
})
