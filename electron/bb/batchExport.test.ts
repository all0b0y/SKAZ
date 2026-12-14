import { describe, expect, it, vi } from 'vitest';
import type { KbMessage } from '../../frontend/src/api/kb/types.gen';
import { BbBackendError } from './backend';
import { createBbBatchExport } from './batchExport';

const target = '/some/test/export';
const tuple = { chat_id: 'bb-chat', thread_id: 'thread', project_id: 'project', host_id: 'host', provider_id: 'codex' };
const session = { libraryId: 'lib', projectId: 'project', hostId: 'host' };
const scopeRevision = '5'.repeat(64);
const response = { file_name: 'Conversation.md', markdown: '# Conversation\n\nA checked answer.', scope_revision: scopeRevision };
const body = { path: target, overwrite: false, items: [{ type: 'chat', id: 'bb-chat' }, { type: 'chat', id: 'legacy' }] };

describe('verified batch chat export', () => {
  it('sends only checked BB content and preserves legacy selection', async () => {
    const message: KbMessage = { id: 'answer', seq: 3, role: 'assistant', created_at: '2026-12-10T11:00:00Z',
      engine: 'codex', model: null, state: 'done', parts: [{ type: 'text', text: 'A checked answer.' }],
      input: null, saved_page_id: null, failure: null };
    const request = vi.fn().mockResolvedValueOnce({ ...tuple, library_id: 'lib' })
      .mockResolvedValueOnce({ ...tuple, library_id: 'lib' }).mockResolvedValueOnce({
        file_name: response.file_name, content: response.markdown, format: 'markdown', scope_revision: scopeRevision,
      })
      .mockRejectedValueOnce(new BbBackendError(404, 'BB_BINDING_NOT_FOUND'))
      .mockResolvedValueOnce({ written: [], skipped: [] });
    const dispatch = vi.fn().mockResolvedValue({ kind: 'snapshot', source: 'bb', archived: false,
      chat: { id: 'bb-chat', messages: [message] }, older: null });
    const consumeTarget = vi.fn().mockResolvedValue(true);
    const batch = createBbBatchExport({ bootstrap: { getSession: () => session }, backend: { request }, dispatch, consumeTarget });

    const result = await batch(body);

    expect(result).toEqual({ written: [], skipped: [] });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(consumeTarget).toHaveBeenCalledExactlyOnceWith(target);
    expect(request).toHaveBeenLastCalledWith('POST', '/kb/internal/bb/export-items', {
      ...body, chats: [{ ...tuple, ...response }],
    });
  });

  it('rejects renderer-provided Markdown and never writes to an unapproved target', async () => {
    const request = vi.fn();
    const consumeTarget = vi.fn().mockResolvedValue(false);
    const batch = createBbBatchExport({ bootstrap: { getSession: () => undefined }, backend: { request },
      dispatch: vi.fn(), consumeTarget });

    await expect(batch({ ...body, chats: [response] })).rejects.toThrow('Invalid export request.');
    await expect(batch({ ...body, items: [{ type: 'page', id: 'page' }] })).rejects.toThrow('Choose the export folder again.');
    expect(consumeTarget).toHaveBeenCalledExactlyOnceWith(target);
    expect(request).not.toHaveBeenCalled();
  });
});
