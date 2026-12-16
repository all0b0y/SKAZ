import { describe, expect, it } from 'vitest';
import { isBbChatRequest } from './chatPolicy';

const send = {
  op: 'send', requestId: '7cca4432-02ec-4639-a96f-ae1da657c98e',
  providerId: 'acp-hermes-agent', scope: { kind: 'all' }, context: {},
  input: { text: 'What is in this transcript?', attachments: [], mentions: [], quotes: [] },
};

describe('BB chat wire boundary', () => {
  it('allows structured input but refuses an attachment path and foreign model provider', () => {
    expect(isBbChatRequest(send)).toBe(true);
    expect(isBbChatRequest({ ...send, providerId: 'arbitrary-sdk-provider' })).toBe(false);
    expect(isBbChatRequest({ ...send, input: { ...send.input, attachments: ['/tmp/raw-path'] } })).toBe(false);
  });

  it('rejects unknown operations, overlong input and foreign SDK fields', () => {
    expect(isBbChatRequest({ op: 'shell', path: '/tmp' })).toBe(false);
    expect(isBbChatRequest({ ...send, threadId: 'remote' })).toBe(false);
    expect(isBbChatRequest({ ...send, input: { ...send.input, text: 'x'.repeat(100_001) } })).toBe(false);
    expect(isBbChatRequest({ op: 'snapshot', chatId: 'chat-a', before: { anchorSeq: -1, anchorId: 'row-1' } })).toBe(false);
  });
});

it('accepts text intent without renderer-supplied sources, answer bodies or review grants', () => {
  const input = { ...send.input, text: 'Check this claim' };
  const valid = { kind: 'text', message_id: 'bb-turn:answer', text: 'The iris has five petals', intent: 'wrong' };
  const accepts = (selection: unknown) => isBbChatRequest({ ...send, chatId: 'chat-a', input: { ...input, selection } });
  expect(accepts(valid)).toBe(true);
  expect(accepts({ ...valid, intent: 'explain' })).toBe(true);
  for (const change of [{ text: '' }, { text: ' ' }, { text: 'x'.repeat(8001) }, { intent: 'ask' },
    { sources: ['p:pg-elsewhere'] }, { answer: 'fake' }, { review_ref: 'fake' }]) {
    expect(accepts({ ...valid, ...change })).toBe(false);
  }
});
