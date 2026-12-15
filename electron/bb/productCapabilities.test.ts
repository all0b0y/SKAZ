import { describe, expect, it, vi } from 'vitest';
import { createProductBbCapabilities } from './productCapabilities';

vi.mock('./artifacts', () => ({ saveWorkspaceArtifact: vi.fn() }));

const chatId = 'chat-paper';
const interactionId = 'q-pick';
const target = { op: 'product.answer', chatId, interactionId };
const question = { id: interactionId, prompt: 'Which one?', options: [{ label: 'First', value: '0' },
  { label: 'Second', value: '1' }], allowFreeText: true, required: true, multiSelect: false };

function fixture() {
  const thread = { id: 'thread', projectId: 'project', providerId: 'codex', archivedAt: null,
    visibility: 'visible', deletedAt: null };
  const session = { hostId: 'host', libraryId: 'library', projectId: thread.projectId,
    client: { threads: { get: vi.fn().mockResolvedValue(thread) } } };
  const getSession = vi.fn().mockReturnValue(session);
  const post = vi.fn<(path: string, body?: unknown) => Promise<{ kind: string; text?: string; extra?: boolean }>>()
    .mockResolvedValue({ kind: 'ok' });
  const request = vi.fn().mockImplementation(async (method: string, path: string, body?: unknown) => {
    if (method === 'POST') { return post(path, body); }
    if (path.endsWith('/bindings/' + chatId)) {
      return { chat_id: chatId, project_id: thread.projectId, thread_id: thread.id, provider_id: thread.providerId,
        host_id: session.hostId, library_id: session.libraryId, archived_at_ms: null };
    }
    return { interactions: [{ id: interactionId, title: question.prompt, kind: 'question', status: 'pending',
      questions: [question], late: true, decisions: ['allow'], undoable: true, private: 'do not show' }] };
  });
  return { call: createProductBbCapabilities({ bootstrap: { getSession }, backend: { request } }), post, request, getSession };
}

describe('BB wiki cards', () => {
  it('carries the action, the new title and the links, and drops what a card cannot show', async () => {
    const { call, request } = fixture();
    const wiki = { action: 'rename', newTitle: 'Цикл Карно и КПД', linkingPages: 2, more: 0, private: 'do not show',
      changes: [{ op: 'add', before: null, after: 'Text' }, { op: 'grant', before: null, after: 'x' }] };
    const read = request.getMockImplementation()!;
    request.mockImplementation(async (method: string, path: string, body?: unknown) => path.endsWith('/bindings/' + chatId) ? read(method, path, body)
      : { interactions: [{ id: interactionId, title: 'Цикл Карно', kind: 'wiki_edit', status: 'pending', decisions: ['allow', 'deny'], wiki }] });
    const response = await call({ op: 'product.list', chatId });
    expect(response).toMatchObject({ interactions: [{ wiki: { action: 'rename', newTitle: 'Цикл Карно и КПД', linkingPages: 2,
      changes: [{ op: 'add', before: null, after: 'Text' }] } }] });
    expect(JSON.stringify(response)).not.toContain('do not show');
    expect(JSON.stringify(response)).not.toContain('grant');
  });
});

describe('BB product questions', () => {
  it('projects a late question with no approval or undo authority', async () => {
    const { call } = fixture();
    const response = await call({ op: 'product.list', chatId });
    expect(response).toMatchObject({ kind: 'product', interactions: [{ id: interactionId, kind: 'question',
      status: 'pending', late: true, questions: [question], decisions: [], undoable: false }] });
    expect(JSON.stringify(response)).not.toContain('do not show');
  });
  it('posts a choice or text and forwards the backend’s follow-up only for a late answer', async () => {
    const { call, post } = fixture();
    const path = '/kb/internal/bb/product/chat-paper/q-pick/answer';
    expect(await call({ ...target, optionIndex: 0 })).toEqual({ kind: 'ok' });
    expect(post).toHaveBeenLastCalledWith(path, { option_index: 0 });
    post.mockResolvedValue({ kind: 'message', text: 'Answer to the question: Other', extra: true });
    expect(await call({ ...target, text: 'Other' })).toEqual({ kind: 'message', text: 'Answer to the question: Other' });
    expect(post).toHaveBeenLastCalledWith(path, { text: 'Other' });
    post.mockResolvedValue({ kind: 'message', text: '' });
    await expect(call({ ...target, text: 'Other' })).rejects.toThrow();
  });
  it('rejects ambiguous answers and invalid bindings before the call', async () => {
    const { call, request } = fixture();
    for (const invalid of [{}, { text: '' }, { text: 'x', optionIndex: 1 }, { optionIndex: -1 },
      { optionIndex: 4 }, { optionIndex: 0.1 }, { text: 'yes', threadId: 'other' }, { interactionId: '../', text: 'a' }]) {
      await expect(call({ ...target, ...invalid })).rejects.toThrow();
    }
    expect(request).not.toHaveBeenCalled();
  });
  it('never forwards a message into another library if the session changed during the answer', async () => {
    const { call, post, getSession } = fixture();
    post.mockImplementation(async () => {
      getSession.mockReturnValue(undefined);
      return { kind: 'message', text: 'Answer to the question: Other' };
    });
    await expect(call({ ...target, text: 'Other' })).rejects.toThrow('active library changed');
  });
});
