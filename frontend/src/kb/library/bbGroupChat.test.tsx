import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { BbChatRequest, BbChatResponse } from '../../api/bbChat';
import { chatWorld } from '../test/fakeBridge';
import { renderKb } from '../test/renderKb';

it('starts a scoped bb chat from the named folder and keeps the ordinary draft separate', async () => {
  const user = userEvent.setup();
  const world = chatWorld();
  world.agents.default = 'codex';
  const sentChat = { ...world.chats[0]!, id: 'physics-chat', engine: 'codex' as const, folder_ids: ['phys'] };
  const bbChat = vi.fn(async (request: BbChatRequest): Promise<BbChatResponse> => {
    switch (request.op) {
      case 'list': return { kind: 'list', chats: [], boundChatIds: [] };
      case 'send': return { kind: 'sent', chatId: 'physics-chat', requestId: request.requestId, delivery: 'sent' };
      case 'snapshot':
        if (request.chatId === sentChat.id) {
          return { kind: 'snapshot', chat: sentChat, source: 'bb', archived: false, older: null };
        }
        return { kind: 'legacy', chatId: request.chatId };
      default: throw new Error('Unexpected chat request.');
    }
  });
  const { services, fake } = renderKb({ world, prefs: { section: 'materials' }, bridge: { bbChat } });
  const panel = await screen.findByRole('region', { name: 'Materials' });
  const ordinary = await screen.findByRole('textbox', { name: 'Message' });
  await user.type(ordinary, 'Keep my ordinary draft');
  act(() => { services.ui.getState().openDoc('m3'); });
  const openGroup = async () => {
    await user.click(await within(panel).findByRole('button', { name: 'Folder actions: Physics' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Ask in this folder' }));
    const draft = await screen.findByRole('textbox', { name: 'Message' });
    expect(draft).toHaveAttribute('aria-placeholder', 'Ask about Physics…');
    return draft;
  };
  const draft = await openGroup();
  expect(draft).toHaveTextContent('');
  expect(bbChat.mock.calls.some(([request]) => request.op === 'send')).toBe(false);
  act(() => {
    services.chats.getState().setDraftSearchRules({
      settings: {}, web: null, sources_only: true, everywhere_once: false, differs: true, label: null,
      active: { never: [], settings_never: [], only: [], prefer: [], origin: 'chat', everywhere_once: false },
      sources: [{ id: 'm1', kind: 'material', title: null }],
      excluded: [{ id: 'm2', kind: 'material', title: null }],
    });
  });
  await user.type(draft, 'Explain the physics notes{Enter}');
  await waitFor(() => {
    expect(bbChat.mock.calls.find(([request]) => request.op === 'send')?.[0]).toMatchObject({
      op: 'send', input: { text: 'Explain the physics notes' }, context: {},
      scope: { kind: 'group', folder_id: 'phys' },
      searchRules: { sources_only: true, sources: ['m1'], excluded: ['m2'] },
    });
  });
  const legacyGeneration = /^\/kb\/chats(?:\/[^/]+\/messages)?$/u;
  expect(fake.calls.some(({ method, path }) => method === 'POST' && legacyGeneration.test(path))).toBe(false);
  act(() => { services.chats.getState().open(null); });
  expect(await screen.findByRole('textbox', { name: 'Message' })).toHaveTextContent('Keep my ordinary draft');
});
