import { createServer } from 'node:http';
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
    expect(getHandle).not.toHaveBeenCalled();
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
