import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBbBackend } from './backend';

describe('the private BB backend channel', () => {
  const servers: Array<ReturnType<typeof createServer>> = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); })));
  });

  it('rejects public mutations, unknown internal routes and malformed queries before acquiring a handle', async () => {
    const getHandle = vi.fn();
    const client = createBbBackend({ getHandle });
    for (const path of ['/kb/chats', '/kb/internal/bb/arbitrary', '/kb/internal/bb/../secret', '/kb/internal/bb/bind?x=?y',
      '/kb/internal/bb/product/chat/id/unknown']) {
      await expect(client.request('POST', path, {})).rejects.toThrow('Invalid SKAZ internal request');
    }
    await expect(client.request('GET', '/kb/internal/bb/activate')).rejects.toThrow();
    for (const suffix of ['-1', '1&wait=0', '1#next', '../other', '1\n', '12345678901234567']) {
      await expect(client.request('GET', '/kb/internal/bb/product/chat/changes?after=' + suffix)).rejects.toThrow();
    }
    expect(getHandle).not.toHaveBeenCalled();
  });

  it('only permits a question answer on the bound product POST route', async () => {
    const getHandle = vi.fn();
    const client = createBbBackend({ getHandle });
    const path = '/kb/internal/bb/product/chat-id/q-id/answer';
    await expect(client.request('GET', path)).rejects.toThrow('Invalid SKAZ internal request');
    await expect(client.request('POST', path + '?other=chat')).rejects.toThrow('Invalid SKAZ internal request');
    expect(getHandle).not.toHaveBeenCalled();
    await expect(client.request('POST', path, { option_index: 0 })).rejects.toThrow('SKAZ backend is unavailable');
    expect(getHandle).toHaveBeenCalledOnce();
  });

  it('leaves all four request slots available while waiting for SKAZ approvals', async () => {
    let start!: () => void;
    let finish!: () => void;
    const ready = new Promise<void>(resolve => { start = resolve; });
    const released = new Promise<void>(resolve => { finish = resolve; });
    const ordinary = new Set<ServerResponse>();
    const server = createServer((req, res) => {
      if (req.url?.includes('/changes?')) {
        res.once('close', finish);
        start();
        return;
      }
      ordinary.add(res);
      if (ordinary.size === 4) { for (const response of ordinary) { response.end('{}'); } }
    });
    servers.push(server);
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') { throw new Error('Missing test TCP address.'); }
    const handle = { port: address.port, token: crypto.randomUUID() };
    const client = createBbBackend({ getHandle: () => handle });
    const abort = new AbortController();
    const waiting = client.request('GET', '/kb/internal/bb/product/chat/changes?after=42', undefined, abort.signal);
    try {
      await Promise.race([ready, waiting]);
      await Promise.all(Array.from({ length: 4 }, () => client.request('GET', '/kb/library', undefined, AbortSignal.timeout(2000))));
      expect(ordinary.size).toBe(4);
    } finally { abort.abort(); }
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    await released;
  });

  it('keeps the backend credential on loopback, never follows redirects and exposes only a stable error code', async () => {
    const seen: Array<string> = [];
    const server = createServer((req, res) => {
      expect(req.headers.authorization).toBe('Bearer test-only');
      seen.push(req.url!);
      if (req.url!.endsWith('/activate')) {
        res.writeHead(409).end(JSON.stringify({ detail: 'BB_ACTIVATION_STALE', private: 'not-for-renderer' }));
      } else { res.writeHead(307, { Location: '/private' }).end(); }
    });
    servers.push(server);
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') { throw new Error('Missing test TCP address.'); }
    const handle = { port: address.port, token: 'test-only' };
    const client = createBbBackend({ getHandle: () => handle });
    await expect(client.request('POST', '/kb/internal/bb/activate', {})).rejects.toMatchObject({ status: 409, code: 'BB_ACTIVATION_STALE' });
    await expect(client.request('GET', '/kb/library')).rejects.toMatchObject({ status: 307 });
    expect(seen).toEqual(['/kb/internal/bb/activate', '/kb/library']);
  });

  it('only exposes the public refusal text of an Undo, not internal errors or unrelated details', async () => {
    const reason = "“Seminar” changed after the agent's change, so SKAZ can't undo it any more.";
    const server = createServer((req, res) => {
      res.writeHead(req.url?.includes('/error/') ? 500 : 409)
        .end(JSON.stringify({ detail: reason, code: 'CHANGED', private: 'not-for-renderer' }));
    });
    servers.push(server);
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') { throw new Error('Missing test TCP address.'); }
    const client = createBbBackend({ getHandle: () => ({ port: address.port, token: 'test-only' }) });
    const product = '/kb/internal/bb/product/chat/';
    await expect(client.request('POST', product + 'page/undo')).rejects.toMatchObject({ status: 409, undoMessage: reason });
    await expect(client.request('POST', product + 'page/decide')).rejects.not.toHaveProperty('undoMessage', reason);
    await expect(client.request('POST', product + 'error/undo')).rejects.not.toHaveProperty('undoMessage', reason);
    await expect(client.request('GET', '/kb/internal/bb/product/undo')).rejects.not.toHaveProperty('undoMessage', reason);
  });

  it('reuses the backend socket until the active runtime changes', async () => {
    const server = createServer((_req, res) => { res.end('{}'); });
    servers.push(server);
    const opened = vi.fn();
    server.on('connection', opened);
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') { throw new Error('Missing test TCP address.'); }
    let handle = { port: address.port, token: crypto.randomUUID() };
    const client = createBbBackend({ getHandle: () => handle });
    await client.request('GET', '/kb/library');
    await client.request('POST', '/kb/internal/bb/activate', {});
    expect(opened).toHaveBeenCalledTimes(1);
    handle = { ...handle, token: crypto.randomUUID() };
    await client.request('GET', '/kb/library');
    expect(opened).toHaveBeenCalledTimes(2);
  });
});
