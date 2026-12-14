import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { BbChatRequest, BbChatResponse } from '../../api/bbChat';
import type { BbCapabilityRequest, BbCapabilityResponse } from '../../api/bbCapabilities';
import { chatWorld } from '../test/fixtures';
import { renderKb } from '../test/renderKb';

it('[feature:chat.usage] reports real context capacity and compares total tokens with the last turn', async () => {
  const world = chatWorld();
  const chat = world.chats.find((row) => row.id === 'c1')!;
  const user = userEvent.setup();
  const bbChat = async (request: BbChatRequest): Promise<BbChatResponse> => {
    if (request.op === 'list') { return { kind: 'list', chats: [chat], boundChatIds: [chat.id] }; }
    if (request.op === 'queue') { return { kind: 'queue', items: [] }; }
    return { kind: 'snapshot', source: 'bb', archived: false, older: null, chat };
  };
  const total = { input: 260, output: 110, cachedInput: 200, reasoningOutput: 20, cacheReadInput: null, cacheWriteInput: null };
  const bbCapability = vi.fn(async (request: BbCapabilityRequest): Promise<BbCapabilityResponse> => {
    if (request.op === 'usage.get') {
      return { kind: 'usage', usage: { context: { usedTokens: 400, windowTokens: 1000 }, total,
        last: { ...total, input: 230, output: 16 } } };
    }
    if (request.op === 'interactions.list') { return { kind: 'interactions', interactions: [] }; }
    return { kind: 'product', interactions: [] };
  });
  const { services: { chats } } = renderKb({ world, bridge: { bbChat, bbCapability } });
  await act(async () => { chats.getState().open('c1'); });
  await user.click(await screen.findByRole('button', { name: 'Context 40% full' }));
  expect(bbCapability).toHaveBeenCalledWith({ op: 'usage.get', chatId: chat.id });
  const panel = within(await screen.findByRole('dialog', { name: 'Context' }));
  expect(panel.getByText('600')).toBeVisible();
  expect(panel.queryByRole('button', { name: 'Branch' })).toBeNull();
  await user.click(panel.getByRole('button', { name: 'Details' }));
  expect(panel.getByRole('row', { name: 'Output 110 16' })).toBeVisible();
  expect(panel.getByText('Cache reads and writes are not reported by this agent.')).toBeVisible();
  await user.click(panel.getByRole('button', { name: 'Hide details' }));
  expect(panel.queryByRole('table')).toBeNull();
});
