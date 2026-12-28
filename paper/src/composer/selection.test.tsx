import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { BbChatSnapshot } from '../types'
import type { Draft } from '../chats/model'
import Composer from './index'

const language = vi.hoisted(() => ({ data: 'same' }))
const openReader = vi.hoisted(() => vi.fn())
vi.mock('../core', () => ({
  useRoute: () => ({ p: {} }), useData: () => language, Icon: () => null, openReader,
  report: vi.fn(), toast: vi.fn(), get: vi.fn(), mark: vi.fn(),
}))
vi.mock('./Focus', () => ({ useFocus: () => ({ ready: true, focus: { mode: 'library' }, sources: [] }) }))
vi.mock('./Picker', () => ({
  usePicker: () => ({ ready: true, enabled: true, providerId: 'codex', models: { data: [] } }),
  ChoiceLabel: () => null,
}))
vi.mock('./Usage', () => ({ Usage: () => null }))

function setup(question: string) {
  vi.stubGlobal('skazPaper', { warmup: async () => undefined })
  const now = '2026-01-01T00:00:00Z'
  const row = { state: 'done', engine: 'codex', created_at: now, model: null, failure: null, saved_page_id: null } as const
  const chat: BbChatSnapshot = {
    id: 'chat', title: 'Example', engine: 'codex', model: null, effort: null, pinned: false,
    created_at: now, updated_at: now, state: 'idle', cursor: 2, recording_material_id: null,
    last_preview: '', folder_ids: [], unread: false,
    messages: [
      { ...row, seq: 1, id: 'user', role: 'user', parts: [{type: 'text', text: question}],
        input: { text: question, attachments: [], mentions: [], quotes: [] } },
      { ...row, seq: 2, id: 'bb-turn:one', role: 'assistant', input: null,
        parts: [{type: 'text', text: 'A test phrase.'}] },
    ],
  }
  const onSend = vi.fn<(draft: Draft) => Promise<void>>().mockResolvedValue(undefined)
  render(<Composer home={false} chat={chat} busy={false} onSend={onSend} onStop={vi.fn()} />)
  const pin = { chatId: 'chat', index: 0, messageId: 'bb-turn:one', text: 'A test phrase',
    cite: { kind: 'wiki' as const, id: 'pg-not-for-server', seg: 'c-1' } }
  act(() => { window.dispatchEvent(new CustomEvent('paper:pin', { detail: pin })) })
  return onSend
}

afterEach(() => {
  vi.unstubAllGlobals()
  language.data = 'same'
})

it.each([
  ['Where did this happen?', 'That’s wrong', 'wrong', 'That’s wrong'],
  ['Объясни ответ', 'Explain more', 'explain', 'Объясни подробнее'],
])('sends the marked passage independently from the prompt for %s', async (question, label, intent, prefix) => {
  const onSend = setup(question)
  fireEvent.click(screen.getByRole('button', { name: label }))
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
  const input = onSend.mock.calls[0]?.[0].input
  expect(input?.selection).toEqual({ kind: 'text', message_id: 'bb-turn:one', text: 'A test phrase', intent })
  expect(input?.quotes).toEqual([])
  expect(input?.text.startsWith(prefix)).toBe(true)
  expect(JSON.stringify(input)).not.toContain('pg-not-for-server')
})

it('uses the chosen answer language even for a foreign passage', async () => {
  language.data = 'fr'
  const onSend = setup('What happened?')
  fireEvent.click(screen.getByRole('button', { name: 'Explain more' }))
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
  expect(onSend.mock.calls[0]?.[0].input.text).toMatch(/^Explique/)
})
