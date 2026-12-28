import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useSourcePreview } from '../composer/Sources';
import { chatRequest } from '../chats/model';
import type { BbPreviewRequest } from '../types';

vi.mock('../chats/model', () => ({ chatRequest: vi.fn() }));
vi.mock('../composer/references', () => ({ asMention: vi.fn(), tokenLabel: vi.fn() }));

afterEach(() => { vi.useRealTimers(); });

const request = (text: string): BbPreviewRequest => ({ op: 'previewSources', chatId: 'test-chat',
  input: { text, attachments: ['item-one'], quotes: [], mentions: [] }, context: {} });
it('reuses the source preview while drafting ordinary words around an unchanged small attachment', async () => {
  vi.useFakeTimers();
  vi.mocked(chatRequest).mockResolvedValue({ kind: 'sources', sources: [{
    kind: 'attachment', index: 0, state: 'included', useful_chars: 80, packet_chars: 310,
  }], revision: 'fixed', requires_visual: false, can_text_only: true });
  const { result, rerender } = renderHook(({ text }) => useSourcePreview(request(text), ''),
    { initialProps: { text: 'Read' } });
  for (const text of ['Read', 'Read the', 'Read the note', 'Read the note please']) {
    rerender({ text });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(result.current.data?.revision).toBe('fixed');
  }
  const sent = vi.mocked(chatRequest).mock.calls.map(([message]) => JSON.stringify(message));
  expect(sent.length).toBe(1);
});
