import { act, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { BbChatRequest, BbChatResponse } from '../../api/bbChat';
import { chatWorld } from '../test/fakeBridge';
import { renderKb } from '../test/renderKb';

it('keeps one subscription through an initial bb outage and preserves snapshots on refresh failure', async () => {
  const world = chatWorld();
  const historical = world.chats[0]!;
  const active = { ...historical, id: 'native-follow', title: 'Native chat', engine: 'codex' as const };
  let unavailable = false;
  let attempts = 0;
  const settledGuard = new Promise<BbChatResponse>(() => {});
  const watch = vi.fn<(chatId: string | null) => Promise<void>>(async () => {});
  let changed: ((chatId: string) => void) | undefined;
  const bbChat = vi.fn(async (request: BbChatRequest): Promise<BbChatResponse> => {
    if (request.op === 'list' && !unavailable) {
      return { kind: 'list', chats: [active], boundChatIds: [active.id] };
    }
    if (request.op === 'list') {
      return { kind: 'error', code: 'BB_NOT_READY', message: 'The chat engine is still starting.' };
    }
    if (request.op !== 'snapshot') { throw new Error('Unexpected chat request.'); }
    if (request.chatId !== active.id) { return { kind: 'legacy', chatId: request.chatId }; }
    attempts++;
    if (unavailable) {
      // Cap the test transport's errors so a hot retry loop cannot monopolize the test runner.
      if (attempts > 5) { return settledGuard; }
      return { kind: 'error', code: 'BB_NOT_READY', message: 'The chat engine is still starting.' };
    }
    return { kind: 'snapshot', source: 'bb', archived: false, older: null, chat: active };
  });
  const { services, fake } = renderKb({
    world,
    bridge: {
      bbChat,
      bbWatch: watch,
      onBbChanged(callback) {
        changed = callback;
        return () => { if (changed === callback) { changed = undefined; } };
      },
    },
  });
  act(() => { services.chats.getState().open(historical.id); });
  await waitFor(() => expect(services.chats.getState().chats[historical.id]?.bbSource).toBe('legacy'));
  await waitFor(() => expect(services.chats.getState().list.some((chat) => chat.id === historical.id)).toBe(true));

  vi.useFakeTimers();
  try {
    unavailable = true;
    await act(async () => { services.chats.getState().open(active.id); });
    expect(attempts).toBe(1);
    expect(screen.getByText('The chat engine is still starting.')).toBeInTheDocument();
    expect(services.chats.getState().chats[historical.id]?.chat?.title).toBe(historical.title);

    await act(async () => { await vi.advanceTimersByTimeAsync(1999); });
    expect(attempts).toBe(1);
    unavailable = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(attempts).toBe(2);
    expect(services.chats.getState().chats[active.id]?.bbSource).toBe('bb');
    expect(watch).toHaveBeenCalledWith(active.id);

    unavailable = true;
    await act(async () => {
      changed?.(active.id);
      await services.chats.getState().loadList();
    });
    expect(attempts).toBe(3);
    expect(services.chats.getState().chats[active.id]?.chat?.title).toBe(active.title);
    expect(services.chats.getState().list.some((chat) => chat.id === historical.id)).toBe(true);
    const unguardedDetail = fake.calls.some(({ method, path, query }) => method === 'GET'
      && path === `/kb/chats/${active.id}` && query?.legacy_only !== true);
    expect(unguardedDetail).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
