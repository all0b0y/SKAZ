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

  it('limits account preflight to a single agent and optional provider on the private GET channel',async()=>{
    const getHandle=vi.fn();
    const client=createBbBackend({getHandle});
    const route='/kb/accounts/route/';
    for (const segment of ['other','codex/','codex?provider=','hermes?provider=x&extra=x',
      'opencode?provider=x/y','codex?provider=x\n','hermes?provider='+ 'a'.repeat(81)]) {
      await expect(client.request('GET',route+segment)).rejects.toThrow('Invalid SKAZ internal request');
    }
    await expect(client.request('POST',route+'opencode',{})).rejects.toThrow('Invalid SKAZ internal request');
    expect(getHandle).not.toHaveBeenCalled();
    for (const segment of ['codex?provider=openai','hermes','opencode?provider=opencode-zen']) {
      await expect(client.request('GET',route+segment)).rejects.toThrow('SKAZ backend is unavailable');
    }
  });

  it('only admits tool grants by POST for exactly one chat ID', async () => {
    const getHandle = vi.fn();
    const client = createBbBackend({getHandle});
    const route = '/kb/internal/bb/tool-grants/';
    await expect(client.request('GET', route+'chat-id')).rejects.toThrow('Invalid SKAZ internal request');
    for (const suffix of ['', 'chat/clear', 'chat?key=calculate', 'other#chat', 'a%2Fb',
      '../other', 'chat\r\n', 'a'.repeat(129)]) {
      await expect(client.request('POST', route+suffix, {})).rejects.toThrow('Invalid SKAZ internal request');
    }
    expect(getHandle).not.toHaveBeenCalled();
    for (const id of ['x','chat-ABC_12','a'.repeat(128)]) {
      await expect(client.request('POST', route+id, {})).rejects.toThrow('SKAZ backend is unavailable');
    }
    expect(getHandle).toHaveBeenCalledTimes(3);
  });

  it('keeps the tool grant key in the private POST body and preserves the chat binding', async () => {
    const route = '/kb/internal/bb/tool-grants/chat-id';
    const owner = {thread_id:'thread',project_id:'project',host_id:'host',provider_id:'codex'};
    const key = 'mcp:ext-012345678abc:orders';
    const received: Array<unknown> = [];
    const server = createServer((req,res) => {
      let payload = '';
      req.setEncoding('utf8');
      req.on('data', (chunk:string) => {payload += chunk;});
      req.on('end', () => {
        received.push([req.method, req.url, req.headers.authorization, payload]);
        res.end(JSON.stringify({keys:[key],productCount:1}));
      });
    });
    servers.push(server);
    await new Promise<void>(resolve => {server.listen(0,'127.0.0.1',resolve);});
    const address = server.address();
    if (!address || typeof address === 'string') {throw new Error('Missing test TCP address.');}
    const client = createBbBackend({getHandle:()=>({port:address.port,token:'test-only'})});
    const body = {action:'grant',...owner,key};
    await expect(client.request('POST',route,body)).resolves.toEqual({keys:[key],productCount:1});
    expect(received).toEqual([['POST',route,'Bearer test-only',JSON.stringify(body)]]);
  });

  it('CH-06 delivers the cancelled receipt through the private HTTP client and accepts an empty 204', async () => {
    const path = '/kb/internal/bb/cancel-turn';
    const receipt = {chat_id:'chat',thread_id:'thread',host_id:'host',project_id:'project',
      provider_id:'codex',request_id:'cancelled-receipt'};
    const received: Array<unknown> = [];
    const server = createServer((req, res) => {
      let payload = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => { payload += chunk; });
      req.on('end', () => {
        received.push([req.method, req.url, req.headers.authorization, payload]);
        res.writeHead(204).end();
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') { throw new Error('Missing test TCP address.'); }
    const client = createBbBackend({getHandle: () => ({port:address.port, token:'test-only'})});
    await expect(client.request('POST', path, receipt)).resolves.toBeUndefined();
    await expect(client.request('POST', path + '?request_id=other', receipt)).rejects.toThrow('Invalid SKAZ internal request');
    expect(received).toEqual([['POST', path, 'Bearer test-only', JSON.stringify(receipt)]]);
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

it('CH-11 admits only the expected POST routes for chat synchronization, projection and delivery checks', async () => {
  const client = createBbBackend({ getHandle: () => null });
  for (const op of ['sync-chat','turn-inputs','preview','check-dispatch','cancel-turn','complete-turn']) {
    const path = '/kb/internal/bb/' + op;
    await expect(client.request('POST', path, {})).rejects.toThrow('SKAZ backend is unavailable');
    await expect(client.request('GET', path)).rejects.toThrow('Invalid SKAZ internal request');
    await expect(client.request('POST', path + '/other', {})).rejects.toThrow('Invalid SKAZ internal request');
  }
});
