import { request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import type { Socket } from 'node:net';
import WebSocket from 'ws';
import type { RawData } from 'ws';
import { assertBbPeer } from '../bbRuntime';
import type { BbRuntimeHandle } from '../bbRuntime';

const CONNECT_MS = 3500;
const REQUEST_MS = 90_000;
const MAX_BODY_BYTES = 16 * 1024 * 1024;

// The SDK's realtime factory consumes this event-property interface, not the
// native WebSocket itself. Keep the credential and the actual socket in main.
interface BbRealtimeSocket {
  close(): void;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onopen: (() => void) | null;
  readonly readyState: number;
  send(data: string): void;
}

export interface BbTransport {
  baseUrl: string;
  fetch: typeof fetch;
  websocket: (url: string) => BbRealtimeSocket;
}

export function checkedBbUrl(base: string, target: string, protocol: 'http:' | 'ws:'): URL {
  const expected = new URL(base);
  const url = new URL(target);
  if (expected.protocol !== 'http:' || expected.hostname !== '127.0.0.1' || !expected.port
      || url.protocol !== protocol || url.hostname !== expected.hostname || url.port !== expected.port
      || url.username || url.password || url.hash || (protocol === 'ws:' && url.pathname !== '/ws')) {
    throw new Error('The SDK request is outside the private bb address');
  }
  return url;
}

async function ownedConnection(handle: BbRuntimeHandle, url: URL, signal: AbortSignal): Promise<Socket> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(CONNECT_MS)]);
  deadline.throwIfAborted();
  const port = Number(url.port);
  const socket = createConnection({ host: '127.0.0.1', port });
  const abortConnect = () => { socket.destroy(new Error('The private bb connection was cancelled')); };
  deadline.addEventListener('abort', abortConnect, { once: true });
  // Keep an error handler while socket inspection is in progress, before HTTP/ws takes ownership.
  socket.on('error', () => { socket.destroy(); });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    await assertBbPeer(socket, port, handle.groupPid, deadline);
    deadline.throwIfAborted();
    if (socket.destroyed) { throw new Error('The private bb socket closed before authorization'); }
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    deadline.removeEventListener('abort', abortConnect);
  }
}

async function readPostBody(request: Request): Promise<Buffer | undefined> {
  if (!request.body) { return undefined; }
  const reader = request.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) { return Buffer.concat(chunks, size); }
      const chunk: unknown = result.value;
      if (!ArrayBuffer.isView(chunk)) { throw new Error('The bb SDK request body must contain bytes'); }
      size += chunk.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new Error('The bb SDK request body is too large');
      }
      chunks.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    }
  } finally { reader.releaseLock(); }
}

async function sendRequest(handle: BbRuntimeHandle, signal: AbortSignal,
                           input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = checkedBbUrl(handle.baseUrl, request.url, 'http:');
  const deadline = AbortSignal.any([signal, request.signal, AbortSignal.timeout(REQUEST_MS)]);
  deadline.throwIfAborted();
  const bytes = await readPostBody(request);
  const socket = await ownedConnection(handle, url, deadline);
  try {
    const headers = new Headers(request.headers);
    for (const header of ['host', 'connection', 'transfer-encoding', 'content-length', 'proxy-authorization', 'cookie', 'accept-encoding']) {
      headers.delete(header);
    }
    headers.set('authorization', `Bearer ${handle.token}`);
    if (bytes) { headers.set('content-length', String(bytes.length)); }
    return await new Promise<Response>((resolve, reject) => {
      const req = httpRequest({ hostname: '127.0.0.1', port: Number(url.port), path: url.pathname + url.search,
        method: request.method, headers: Object.fromEntries(headers), signal: deadline, createConnection: () => socket,
      }, (incoming) => {
        const status = incoming.statusCode ?? 0;
        if (status < 200 || (status >= 300 && status < 400 && status !== 304)) {
          incoming.resume();
          reject(new Error('The private bb response was not an accepted HTTP response'));
          return;
        }
        const chunks: Array<Buffer> = [];
        let size = 0;
        incoming.on('error', reject);
        incoming.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BODY_BYTES) { incoming.destroy(new Error('The bb SDK response body is too large')); }
          else { chunks.push(chunk); }
        });
        incoming.once('end', () => {
          try {
            const responseHeaders = new Headers();
            for (const [key, value] of Object.entries(incoming.headers)) {
              if (value !== undefined) { responseHeaders.set(key, Array.isArray(value) ? value.join(', ') : value); }
            }
            const empty = status === 204 || status === 205 || status === 304 || request.method === 'HEAD';
            resolve(new Response(empty ? null : Buffer.concat(chunks, size), { status, headers: responseHeaders }));
          } catch (error) { reject(error); }
        });
      });
      req.once('error', reject);
      req.end(bytes);
    });
  } finally { socket.destroy(); }
}

function dataText(data: RawData): string {
  if (Array.isArray(data)) { return Buffer.concat(data).toString('utf8'); }
  return Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data).toString('utf8');
}

function createSocket(handle: BbRuntimeHandle, session: AbortSignal, address: string): BbRealtimeSocket {
  const opening = new AbortController();
  const signal = AbortSignal.any([opening.signal, session]);
  let ws: WebSocket | undefined;
  let closed = false;
  const finish = () => {
    if (closed) { return; }
    closed = true;
    signal.removeEventListener('abort', stop);
    adapter.onclose?.();
  };
  const stop = () => {
    if (ws) { ws.terminate(); }
    else { finish(); }
  };
  const adapter: BbRealtimeSocket = {
    close: () => { opening.abort(); },
    onclose: null, onerror: null, onmessage: null, onopen: null,
    get readyState() { return closed ? WebSocket.CLOSED : ws?.readyState ?? WebSocket.CONNECTING; },
    send: (data) => {
      if (ws?.readyState !== WebSocket.OPEN) { throw new Error('The private bb realtime socket is not open'); }
      ws.send(data);
    },
  };
  signal.addEventListener('abort', stop, { once: true });
  void (async () => {
    const url = checkedBbUrl(handle.baseUrl, address, 'ws:');
    const socket = await ownedConnection(handle, url, signal);
    try {
      signal.throwIfAborted();
      ws = new WebSocket(url, {
        headers: { Authorization: `Bearer ${handle.token}` }, createConnection: () => socket,
        followRedirects: false, handshakeTimeout: CONNECT_MS, maxPayload: MAX_BODY_BYTES,
      });
      ws.on('open', () => { adapter.onopen?.(); });
      ws.on('message', (data) => { adapter.onmessage?.({ data: dataText(data) }); });
      ws.on('error', () => { if (!signal.aborted) { adapter.onerror?.(); } });
      ws.on('close', finish);
    } catch (error) {
      socket.destroy();
      throw error;
    }
  })().catch(() => {
    if (!signal.aborted) { adapter.onerror?.(); }
    finish();
  });
  return adapter;
}

export function createBbTransport(handle: BbRuntimeHandle, session: AbortSignal): BbTransport {
  const signal = AbortSignal.any([handle.signal, session]);
  return {
    baseUrl: handle.baseUrl,
    fetch: (input, init) => sendRequest(handle, signal, input, init),
    websocket: (address) => createSocket(handle, signal, address),
  };
}
