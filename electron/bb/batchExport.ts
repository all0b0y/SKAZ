import { isAbsolute } from 'node:path';
import type { BbChatRequest, BbChatResponse } from '../../frontend/src/api/bbChat';
import type { KbExportItem, KbExportItemsRequest, KbExportItemsResult } from '../../frontend/src/api/kb/types.gen';
import type { BbBackend } from './backend';
import { BbBackendError } from './backend';
import { record } from './capabilityValues';
import type { BbChatBinding } from './chatBindings';
import { bbChatContent } from './content';
import type { BbContentRuntime, BbExportProjection } from './content';

interface BatchExportOptions {
  backend: BbBackend;
  bootstrap: BbContentRuntime;
  dispatch: (request: BbChatRequest) => Promise<BbChatResponse>;
  consumeTarget: (path: string) => Promise<boolean>;
}

const MAX_BATCH_BYTES = 12_000_000;

function parseRequest(value: unknown): KbExportItemsRequest {
  const body = record(value);
  if (!body || Object.keys(body).some((key) => !['path', 'items', 'overwrite'].includes(key))) {
    throw new Error('Invalid export request.');
  }
  const { path, items, overwrite } = body;
  if (typeof path !== 'string' || path.length > 4096 || path.includes('\0') || !isAbsolute(path)
    || typeof overwrite !== 'boolean' || !Array.isArray(items) || items.length < 1 || items.length > 500) {
    throw new Error('Invalid export request.');
  }
  const selected = items.map((value: unknown): KbExportItem => {
    const item = record(value);
    if (!item || Object.keys(item).some((key) => key !== 'type' && key !== 'id')) {
      throw new Error('Invalid item in export request.');
    }
    const { type, id } = item;
    if ((type !== 'chat' && type !== 'page' && type !== 'material') || typeof id !== 'string'
      || !/^[a-zA-Z0-9_-]{1,200}$/u.test(id)) {
      throw new Error('Invalid item in export request.');
    }
    return { type, id };
  });
  return { path, overwrite, items: selected };
}

export function createBbBatchExport({ backend, bootstrap, dispatch, consumeTarget }: BatchExportOptions) {
  return async (raw: unknown): Promise<KbExportItemsResult> => {
    const body = parseRequest(raw);
    const chats: Array<BbExportProjection> = [];
    const ids = new Set(body.items.filter((item) => item.type === 'chat').map((item) => item.id));
    let bytes = 0;
    for (const chatId of ids) {
      let binding: BbChatBinding;
      try {
        binding = await backend.request('GET', `/kb/internal/bb/bindings/${chatId}`);
      } catch (error) {
        if (error instanceof BbBackendError && error.status === 404 && error.code === 'BB_BINDING_NOT_FOUND') {
          continue; // Python renders genuine legacy chats.
        }
        // Python reports a skipped item for any BB binding without a checked projection.
        continue;
      }
      if (binding.chat_id !== chatId) { continue; }
      await bbChatContent({ op: 'export', chatId, format: 'markdown' }, dispatch, backend, bootstrap, (file) => {
        const size = Buffer.byteLength(file.markdown);
        if (size > MAX_BATCH_BYTES - bytes) { return; }
        if (file.chat_id !== binding.chat_id || file.thread_id !== binding.thread_id
          || file.project_id !== binding.project_id || file.host_id !== binding.host_id
          || file.provider_id !== binding.provider_id) { return; }
        bytes += size;
        chats.push(file);
      });
    }
    if (!await consumeTarget(body.path)) { throw new Error('Choose the export folder again.'); }
    return backend.request<KbExportItemsResult>('POST', '/kb/internal/bb/export-items', { ...body, chats });
  };
}
