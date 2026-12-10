import type { BbChatRequest, BbChatResponse } from '../../api/bbChat';

export type BbChatInvoke = (request: BbChatRequest) => Promise<BbChatResponse>;

export class BbChatActionError extends Error {
  constructor(readonly code: string, message: string, readonly retainRequestId = false) {
    super(message);
  }
}

/** Adapt the trusted chat bridge for the existing chat store. */
export function createBbChatClient(invoke: BbChatInvoke) {
  return { async request(request: BbChatRequest) {
    const reply = await invoke(request);
    if (reply.kind === 'error') { throw new BbChatActionError(reply.code, reply.message, reply.retainRequestId); }
    return reply;
  } };
}
