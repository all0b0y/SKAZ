import { describe, expect, it, vi } from 'vitest';
import type { BbChatRequest, BbChatResponse } from '../../api/bbChat';
import { KbClient } from '../api/client';
import { chatWorld, createFakeBridge } from '../test/fakeBridge';
import { connectBbChats } from './bbChats';
import { createChatsStore } from './chats';

const input = { text: 'Explain this source', mentions: [], attachments: [], quotes: [] };

function setup() {
  const scope = { kind: 'finding', finding_id: 'selected-finding' } as const;
  const fake = createFakeBridge(chatWorld());
  const client = new KbClient(fake.bridge);
  const chats = createChatsStore(client);
  const metadata = fake.world.chats.find((chat) => chat.id === 'c4')!;
  const dispatch = vi.fn(async (request: BbChatRequest): Promise<BbChatResponse> => {
    if (request.op === 'list') { return { kind: 'list', chats: [], boundChatIds: [] }; }
    if (request.op === 'snapshot') { return { kind: 'adoptable', chatId: request.chatId, scope, title: metadata.title }; }
    if (request.op === 'send') {
      return { kind: 'sent', chatId: request.chatId ?? metadata.id, requestId: request.requestId, delivery: 'sent' };
    }
    throw new Error('Unexpected SDK operation.');
  });
  connectBbChats(chats, dispatch, client);
  return { chats, fake, dispatch, metadata };
}

describe('Scoped SDK chat starts', () => {
  it('reads pending metadata, chooses an agent, and sends only through bb on the same id', async () => {
    const { chats, dispatch, fake, metadata } = setup();
    await chats.getState().load(metadata.id);
    expect(chats.getState().chats[metadata.id]?.bbSource).toBe('adoptable');
    expect(await chats.getState().setAgent(metadata.id, {
      engine: 'opencode', model: 'test-model', effort: null,
    })).toMatchObject({ ok: true });
    expect(await chats.getState().send(input, {}, { draftChatId: metadata.id })).toMatchObject({
      ok: true, value: metadata.id,
    });
    expect(dispatch.mock.calls.find(([request]) => request.op === 'send')?.[0]).toMatchObject({
      chatId: metadata.id, providerId: 'acp-opencode', model: 'test-model',
    });
    expect(fake.requestMock.mock.calls.every(([request]) => request.method === 'GET')).toBe(true);
  });

  it('gives an explicit recording precedence over the open document when starting a chat', async () => {
    const { chats, dispatch } = setup();
    await chats.getState().send(input, { open_material_id: 'other-material' }, {
      draftChatId: null, recordingMaterialId: 'own-recording',
    });
    expect(dispatch.mock.calls.find(([request]) => request.op === 'send')?.[0]).toMatchObject({
      scope: { kind: 'session', material_id: 'own-recording' },
    });
  });

  it('uses a single-material scope when an ordinary document is open', async () => {
    const { chats, dispatch } = setup();
    await chats.getState().send(input, { open_material_id: 'ordinary-document' }, { draftChatId: null });
    expect(dispatch.mock.calls.find(([request]) => request.op === 'send')?.[0]).toMatchObject({
      scope: { kind: 'material', material_id: 'ordinary-document' },
    });
  });
});
