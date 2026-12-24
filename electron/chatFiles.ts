// Files the user gives to a chat. The window hands over a File object, the preload turns it into a path
// (or bytes for a pasted picture), and the local service keeps its own checked copy outside the library.

import { types } from 'node:util';
import type { ChatFile, ChatFileResult, SavedChatFile } from '../frontend/src/api/bridge';

const BASE = '/kb/internal/bb/files';
export const MAX_PASTED_BYTES = 40 * 1024 * 1024;
const FILE_ID = /^file-[0-9a-f]{32}$/u;

export interface ChatFileDeps {
  handle: () => { port: number; token: string } | null;
  fetch: typeof fetch;
}

interface Fields { id?: unknown; name?: unknown; size?: unknown; kind?: unknown; path?: unknown; bytes?: unknown; detail?: unknown }
/** Anything from the window or the service. Every field is checked before use. */
const fields = (value: unknown): Fields => typeof value === 'object' && value !== null ? value : {};

/** The service gets a plain name: a separator in it becomes a space. */
function fileName(value: unknown): string | null {
  if (typeof value !== 'string') { return null; }
  const name = Array.from(value, (char) => char.charCodeAt(0) < 32 || char === '/' || char === '\\' ? ' ' : char).join('').trim();
  return name && name.length <= 255 ? name : null;
}

function bytesOf(value: unknown): Uint8Array | null {
  if (types.isArrayBuffer(value)) { return new Uint8Array(value); }
  return types.isUint8Array(value) ? value : null;
}

function readFile(value: unknown): ChatFile | null {
  const { id, name, size, kind } = fields(value);
  return typeof id === 'string' && FILE_ID.test(id) && typeof name === 'string' && typeof size === 'number'
    && (kind === 'picture' || kind === 'document') ? { id, name, size, kind } : null;
}

export function chatFileHandlers(deps: ChatFileDeps) {
  async function call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Response | string> {
    const handle = deps.handle();
    if (!handle) { return 'SKAZ is still starting. Try again in a moment.'; }
    try {
      const response = await deps.fetch(`http://127.0.0.1:${handle.port}${BASE}${path}`, {
        method, headers: { Authorization: `Bearer ${handle.token}`, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
        ...(body !== undefined && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(120_000),
      });
      if (response.ok) { return response; }
      const { detail } = fields(await response.json().catch(() => null));
      return typeof detail === 'string' ? detail : 'This file could not be read.';
    } catch {
      return 'The local service did not answer. Try again.';
    }
  }

  return {
    async add(request: unknown): Promise<ChatFileResult> {
      const { path, ...given } = fields(request);
      const name = fileName(given.name);
      const bytes = bytesOf(given.bytes);
      if (!name || (typeof path === 'string') === !!bytes) { return { ok: false, detail: 'Choose a file to attach.' }; }
      if (bytes && (!bytes.byteLength || bytes.byteLength > MAX_PASTED_BYTES)) {
        return { ok: false, detail: bytes.byteLength ? 'The pasted file is larger than 40 MB.' : 'The pasted file is empty.' };
      }
      const reply = await call('POST', '', bytes ? { name, data: Buffer.from(bytes).toString('base64') } : { name, path });
      if (typeof reply === 'string') { return { ok: false, detail: reply }; }
      const file = readFile(await reply.json().catch(() => null));
      return file ? { ok: true, file } : { ok: false, detail: 'This file could not be read.' };
    },

    /** A small PNG for the chip. Null when the copy is gone or has no picture. */
    async picture(id: unknown): Promise<Uint8Array | null> {
      if (typeof id !== 'string' || !FILE_ID.test(id)) { return null; }
      const reply = await call('GET', `/${id}/picture`);
      return typeof reply === 'string' ? null : new Uint8Array(await reply.arrayBuffer());
    },

    async save(id: unknown): Promise<SavedChatFile> {
      if (typeof id !== 'string' || !FILE_ID.test(id)) { return { ok: false, detail: 'This file is no longer available.' }; }
      const reply = await call('POST', `/${id}/save`);
      if (typeof reply === 'string') { return { ok: false, detail: reply }; }
      const { id: material, name: title } = fields(await reply.json().catch(() => null));
      return typeof material === 'string' && typeof title === 'string'
        ? { ok: true, id: material, title } : { ok: false, detail: 'This file could not be saved.' };
    },
  };
}
