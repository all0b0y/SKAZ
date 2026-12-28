import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { KbAnswerBlockPart, KbCanvasBlock } from '../../types'
import { BesideContext } from '../beside'
import type { Beside } from '../beside'
import { AnswerBlock } from '.'

vi.mock('../../core', () => ({ go: vi.fn(), get: vi.fn(), send: vi.fn(), invalidate: vi.fn(), report: vi.fn(), toast: vi.fn(), openReader: vi.fn(), useData: () => ({}),
  Icon: () => null, Popover: () => null, Dialog: () => null }))
vi.mock('../model', () => ({ copy: vi.fn() }))
vi.mock('../canvas', () => ({ ReadyCanvas: () => <p>Drawn</p>, RecoveredCanvas: () => null }))

const block: KbCanvasBlock = { kind: 'canvas', title: 'Two ways to read', components: [] }
const part: KbAnswerBlockPart = { type: 'answer_block', id: 'b', state: 'ready', block, sources: [], hidden: 0, error: null, raw: null, beside: false, link: null, markdown: null }
const beside = (kept: boolean, keep = vi.fn(() => Promise.resolve())): Beside => ({ focus: false, used: vi.fn(), open: vi.fn(), drawings: { kept: () => kept, keep } })
const show = (value?: Beside) => <BesideContext.Provider value={value}><AnswerBlock part={part} refs={() => null} chatId="chat"/></BesideContext.Provider>

it('keeps a drawing in the dossier once, and only in a topic', async () => {
  const keep = vi.fn(() => Promise.resolve())
  const view = render(show(beside(false,keep)))
  fireEvent.click(screen.getByLabelText('Keep in the dossier'))
  expect(keep).toHaveBeenCalledWith(block)
  await waitFor(() => expect(screen.getByLabelText<HTMLButtonElement>('Keep in the dossier').disabled).toBe(false))
  view.rerender(show(beside(true)))
  expect(screen.getByLabelText<HTMLButtonElement>('In the dossier').disabled).toBe(true)
  view.rerender(show())
  expect(screen.queryByLabelText('In the dossier')).toBeNull()
  expect(screen.getByText('Drawn')).toBeTruthy()
})
