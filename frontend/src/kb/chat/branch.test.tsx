import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { BbChatRequest, BbChatResponse } from '../../api/bbChat';
import type { BbCapabilityRequest, BbCapabilityResponse } from '../../api/bbCapabilities';
import { chatWorld } from '../test/fixtures';
import { renderKb } from '../test/renderKb';

it('[feature:chat.branch] copies through an answer into the next tab and keeps the original intact', async () => {
  const user = userEvent.setup();
  const world = chatWorld();
  const chat = world.chats.find((item) => item.id === 'c1')!;
  chat.messages.push({ ...chat.messages[0]!, id: 'later', seq: 3, parts: [{ type: 'text', text: 'Later' }] });
  const { fake, services: { chats } } = renderKb({ world });
  act(() => { chats.getState().open('c1'); chats.getState().open('c7'); chats.getState().selectTab('c1'); });
  const answer = await screen.findByRole('article', { name: 'Answer' });
  await user.click(within(answer).getByRole('button', { name: 'Branch from here' }));
  const branch = fake.world.chats.find((row) => row.branch_of?.id === 'c1')!;
  expect(branch.messages).toHaveLength(2);
  expect(branch.messages[1]?.parts).toEqual(chat.messages[1]?.parts);
  expect(branch.messages[1]?.id).not.toBe(chat.messages[1]?.id);
  expect(fake.world.chats.find((row) => row.id === 'c1')?.messages).toEqual(chat.messages);
  expect(chats.getState().openTabIds).toEqual(['c1', branch.id, 'c7']);
  expect(chats.getState().currentId).toBe(branch.id);
  expect(screen.getByRole('textbox', { name: 'Message' })).toBeVisible();
  await user.click(within(screen.getByRole('log')).getByRole('button', { name: chat.title }));
  await user.click(await screen.findByRole('button', { name: /More for “Why is there/ }));
  await user.click(await screen.findByRole('menuitem', { name: 'Branch chat' }));
  expect(fake.world.chats.at(-1)?.messages).toHaveLength(3);
  expect(fake.calls.filter((item) => item.path.endsWith('/branch')).map((item) => item.path)).toEqual([
    '/kb/chats/c1/messages/c1-a1/branch', '/kb/chats/c1/messages/later/branch',
  ]);
});

it('[feature:chat.branch] the almost-full notice forks the last native message', async () => {
  const world = chatWorld();
  const chat = world.chats.find((row) => row.id === 'c1')!;
  const user = userEvent.setup();
  const bbChat = vi.fn(async (request: BbChatRequest): Promise<BbChatResponse> => {
    if (request.op === 'list') { return { kind: 'list', chats: [chat], boundChatIds: [chat.id] }; }
    if (request.op === 'snapshot') {
      return { kind: 'snapshot', source: 'bb', archived: false, older: null, chat: { ...chat, id: request.chatId } };
    }
    if (request.op === 'fork') { return { kind: 'forked', chatId: 'branch' }; }
    if (request.op === 'queue') { return { kind: 'queue', items: [] }; }
    throw new Error('Unexpected request');
  });
  const bbCapability = async (request: BbCapabilityRequest): Promise<BbCapabilityResponse> => {
    if (request.op === 'usage.get') {
      return { kind: 'usage', usage: { context: { usedTokens: 80, windowTokens: 100 }, total: null, last: null } };
    }
    if (request.op === 'interactions.list') { return { kind: 'interactions', interactions: [] }; }
    return { kind: 'product', interactions: [] };
  };
  const { services: { chats } } = renderKb({ world, bridge: { bbChat, bbCapability } });
  act(() => { chats.getState().open('c1'); });
  await user.click(await screen.findByRole('button', { name: /Context (usage|80% full)/u }));
  await user.click(await screen.findByRole('button', { name: 'Branch' }));
  expect(bbChat).toHaveBeenCalledWith(expect.objectContaining({ op: 'fork', messageId: 'c1-a1', chatId: 'c1' }));
  await waitFor(() => expect(chats.getState().openTabIds).toEqual(['c1', 'branch']));
});
