// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertBbPeer } from '../bbRuntime';
import { checkedBbUrl, createBbTransport } from './transport';

vi.mock('../bbRuntime', () => ({ assertBbPeer: vi.fn() }));

const base = 'http://127.0.0.1:59123';

describe('bundled bb SDK origin', () => {
  it('accepts only the private HTTP origin and its WebSocket counterpart', () => {
    expect(checkedBbUrl(base, `${base}/api/v1/projects`, 'http:').pathname).toBe('/api/v1/projects');
    expect(checkedBbUrl(base, 'ws://127.0.0.1:59123/ws', 'ws:').pathname).toBe('/ws');
    for (const address of ['http://127.0.0.1:38886/api/v1/projects', 'http://localhost:59123/api/v1/projects',
      'https://127.0.0.1:59123/api/v1/projects', 'http://other@127.0.0.1:59123/api/v1/projects']) {
      expect(() => checkedBbUrl(base, address, 'http:')).toThrow();
    }
    expect(() => checkedBbUrl(base, 'ws://127.0.0.1:59123/other', 'ws:')).toThrow();
  });
});

describe('private bb connection pool', () => {
  const verify = vi.mocked(assertBbPeer);
  const servers: Array<ReturnType<typeof createServer>> = [];
  const controllers: Array<AbortController> = [];
  async function start(reply: RequestListener = (_req, res) => { res.end('ok'); }) {
    const server = createServer(reply);
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') { throw new Error('Expected loopback'); }
    const runtime = new AbortController();
    const library = new AbortController();
    controllers.push(runtime, library);
    const url = 'http://127.0.0.1:' + address.port;
    const handle = {
      baseUrl: url, token: randomUUID(), groupPid: 1234, signal: runtime.signal,
      dataDir: '', packageRoot: '', version: '', hostId: '',
    };
    const transport = createBbTransport(handle, library.signal);
    return { transport, runtime, library, server, handle, url };
  }
  afterEach(async () => {
    verify.mockReset();
    for (const controller of controllers.splice(0)) { controller.abort(); }
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    })));
  });

  it('authenticates a socket only on opening across 50 reads', async () => {
    const { transport, url } = await start();
    for (let i = 0; i < 50; i++) {
      expect(await (await transport.fetch(url)).text()).toBe('ok');
    }
    expect(verify.mock.calls.length).toBeGreaterThan(0);
    expect(verify.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it('counts pending peer inspections toward the four-socket limit', async () => {
    verify.mockImplementation(async () => { await delay(20); });
    const { transport, url, server } = await start();
    const opened = vi.fn();
    server.on('connection', opened);
    const replies = await Promise.all(Array.from({ length: 24 }, () => transport.fetch(url)));
    expect(replies.every((reply) => reply.ok)).toBe(true);
    expect(opened.mock.calls.length).toBeLessThanOrEqual(4);
    expect(verify.mock.calls.length).toBe(opened.mock.calls.length);
  });

  it('does not write credentials or even HTTP headers to a substituted listener', async () => {
    const { transport, url, server } = await start();
    const data = vi.fn();
    server.on('connection', (socket) => socket.on('data', data));
    verify.mockRejectedValueOnce(new Error('Wrong peer'));
    await expect(transport.fetch(url)).rejects.toThrow('Wrong peer');
    await expect(transport.fetch('http://127.0.0.1:1')).rejects.toThrow('outside');
    expect(verify).toHaveBeenCalledTimes(1);
    expect(data).not.toHaveBeenCalled();
  });

  it('discards a late verification result if the owner changes while connecting', async () => {
    const { transport, url, handle, server } = await start();
    const data = vi.fn();
    server.on('connection', (socket) => socket.on('data', data));
    verify.mockImplementationOnce(async () => { handle.groupPid++; });
    await expect(transport.fetch(url)).rejects.toThrow();
    expect(data).not.toHaveBeenCalled();
  });

  it('skips a cancelled request waiting behind the four inspections', async () => {
    const received: Array<string | undefined> = [];
    const { transport, url } = await start((req, res) => {
      received.push(req.url);
      res.end();
    });
    verify.mockImplementation(async () => { await delay(20); });
    const burst = Promise.all(Array.from({ length: 4 }, () => transport.fetch(url)));
    const controller = new AbortController();
    const waiting = transport.fetch(url + '/cancelled', { method: 'POST', signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toThrow();
    await burst;
    await transport.fetch(url + '/next');
    expect(received).toEqual(['/', '/', '/', '/', '/next']);
    expect(verify).toHaveBeenCalledTimes(4);
  });

  it.each(['GET', 'POST'])('retries only a read on disconnect before a response (%s)', async (method) => {
    let attempts = 0;
    const { transport, url } = await start((req, res) => {
      if (++attempts === 1) { req.socket.destroy(); }
      else { res.end('done'); }
    });
    const reply = transport.fetch(url, { method });
    if (method === 'GET') {
      expect(await (await reply).text()).toBe('done');
      expect(attempts).toBe(2);
    } else {
      await expect(reply).rejects.toThrow();
      expect(attempts).toBe(1);
    }
    expect(verify).toHaveBeenCalledTimes(attempts);
  });

  it('does not retry a truncated response', async () => {
    let attempts = 0;
    const { transport, url } = await start((req, res) => {
      attempts++;
      res.write('partial', () => req.socket.destroy());
    });
    await expect(transport.fetch(url)).rejects.toThrow();
    expect(attempts).toBe(1);
  });

  it('stops after a single GET retry on persistent resets', async () => {
    const { transport, url } = await start((request) => request.socket.destroy());
    await expect(transport.fetch(url)).rejects.toThrow();
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it.each(['runtime', 'library', 'groupPid', 'port'])('retires pooled connections on %s change', async (change) => {
    const { runtime, library, handle, server, transport, url } = await start();
    const closed = new Promise<void>((resolve) => {
      server.once('connection', (socket) => socket.once('close', () => resolve()));
    });
    await transport.fetch(url);
    if (change === 'groupPid') { handle.groupPid++; }
    if (change === 'port') { handle.baseUrl = 'http://127.0.0.1:1'; }
    if (change === 'runtime') { runtime.abort(); }
    if (change === 'library') { library.abort(); }
    await expect(transport.fetch(url)).rejects.toThrow();
    await closed;
    expect(verify).toHaveBeenCalledTimes(1);
  });
});
