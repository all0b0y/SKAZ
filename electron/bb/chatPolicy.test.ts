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
