import { act, renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { chatRequest } from '../chats/model'
import { buildInput, useSourcePreview } from '../composer/Sources'
import { fake } from './fakes'

vi.mock('../chats/model', async load => ({ ...await load<object>(),
  chatRequest: vi.fn(async () => ({ kind: 'sources', sources: [{ kind: 'mention', index: 0, state: 'included' }],
    can_text_only: true, requires_visual: false, revision: 'r' })) }))
vi.hoisted(() => { vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} })) })

it('typing a question with one @mention does not re-check the same sources on every pause', async () => {
  vi.useFakeTimers()
  const item = fake<Parameters<typeof buildInput>[0]['refs'][number]>({ id: 'mat-a', type: 'material', title: 'Лекция', icon: '', word: '', sub: '' })
  const request = (text: string) => fake<Parameters<typeof useSourcePreview>[0]>({ op: 'previewSources', chatId: 'c', providerId: 'p', model: 'm', reasoning: null,
    input: buildInput({ text, refs: [item], tokens: [] }).input, context: {} })
  const hook = renderHook(({ text }) => useSourcePreview(request(text), ''), { initialProps: { text: '@Лекция ' } })
  const question = 'что здесь сказано про энтропию и тепловую смерть'
  for (let i = 1; i <= question.length; i++) {
    hook.rerender({ text: '@Лекция ' + question.slice(0, i) })
    // человек печатает неровно: пауза 250 мс после каждого слова, 80 мс между буквами
    await act(async () => { await vi.advanceTimersByTimeAsync(question[i - 1] === ' ' ? 250 : 80) })
  }
  await act(async () => { await vi.advanceTimersByTimeAsync(400) })
  expect(vi.mocked(chatRequest).mock.calls.length).toBe(1)
  vi.useRealTimers()
})
