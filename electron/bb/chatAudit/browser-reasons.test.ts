// Причина отказа браузера доходит до сервера подписанной, без текста ошибки.
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { EventEmitter } from 'node:events';
import { createConnection } from 'node:net';
import type { Socket } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startBrowserBridge } from '../../../electron/browserBridge';
import type { BrowserBridge } from '../../../electron/browserBridge';
import { createBrowserDriver } from '../../../electron/browserDriver';
import { fake } from './fakes';

const electron = vi.hoisted(() => ({ fromPartition: vi.fn(), view: vi.fn<(options: unknown) => object>() }));
vi.mock('electron', () => ({
  session: { fromPartition: electron.fromPartition },
  WebContentsView: class { constructor(o: unknown) { return electron.view(o); } },
}));

const bridges: Array<BrowserBridge> = [];
const sockets: Array<Socket> = [];
afterEach(() => { bridges.splice(0).forEach(b => b.close()); sockets.splice(0).forEach(s => s.destroy()); });

async function ask(bridge: BrowserBridge, payload: unknown): Promise<object | string> {
  const [port, secret] = bridge.env.SKAZ_BROWSER_BRIDGE!.split(':');
  const socket = createConnection({ host: '127.0.0.1', port: Number(port) });
  sockets.push(socket);
  const client = randomBytes(32);
  let buffer = Buffer.alloc(0);
  let ended = false;
  const wake = new EventEmitter();
  socket.on('data', chunk => { buffer = Buffer.concat([buffer, Buffer.from(chunk)]); wake.emit('go'); });
  socket.on('error', () => {});
  socket.once('close', () => { ended = true; wake.emit('go'); });
  const next = async (size: number) => {
    while (buffer.length < size) { if (ended) { return; } await once(wake, 'go'); }
    const part = Buffer.from(buffer.subarray(0, size));
    buffer = buffer.subarray(size);
    return part;
  };
  socket.write(client);
  const server = (await next(32))!;
  const sign = (role: string, data = Buffer.alloc(0)) =>
    createHmac('sha256', Buffer.from(secret!, 'hex')).update(role).update(client).update(server).update(data).digest();
  await next(32);
  const body = Buffer.from(JSON.stringify(payload));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  socket.write(Buffer.concat([length, sign('request', body), body]));
  const header = await next(36);
  if (!header) { return 'closed'; }
  const reply = (await next(header.readUInt32BE()))!;
  expect(header.subarray(4)).toEqual(sign('reply', reply));
  return fake<object>(JSON.parse(reply.toString()));
}

type Page = { load?: (wc: EventEmitter, ses: EventEmitter, url: string) => Promise<void>; url?: string; text?: string; check?: boolean };
function browser(page: Page) {
  const hook = vi.fn();
  let ses: EventEmitter = new EventEmitter();
  electron.fromPartition.mockImplementation(() => ses = Object.assign(new EventEmitter(), {
    webRequest: { onBeforeRequest: hook, onBeforeSendHeaders: hook, onHeadersReceived: hook },
    setProxy: vi.fn(), setPermissionRequestHandler: hook, setPermissionCheckHandler: hook, setDevicePermissionHandler: hook,
    setSpellCheckerEnabled: hook, closeAllConnections: vi.fn(), clearAuthCache: vi.fn(), clearData: vi.fn(),
  }));
  electron.view.mockImplementation(() => {
    let current = '';
    const wc: EventEmitter = Object.assign(new EventEmitter(), {
      loadURL: async (url: string) => { current = page.url ?? url; await page.load?.(wc, ses, url); },
      isDestroyed: () => false, close: vi.fn(), getURL: () => current,
      setWebRTCIPHandlingPolicy: vi.fn(), setWindowOpenHandler: vi.fn(),
      executeJavaScriptInIsolatedWorld: async () => ({ url: current, text: page.text ?? 'Readable', pending: false, truncated: false,
        ...(page.check !== undefined && { check: page.check }) }),
    });
    return { setBounds: vi.fn(), webContents: wc };
  });
}
const command = { action: 'read', proxyPort: 49_300, url: 'https://example.org/paper' };
async function outcome(page: Page) {
  browser(page);
  const bridge = await startBrowserBridge(createBrowserDriver());
  bridges.push(bridge);
  return ask(bridge, command);
}
beforeEach(() => { vi.clearAllMocks(); });

it('names a move to another site', async () => {
  const event = { url: 'https://www.example.org/paper', preventDefault: vi.fn() };
  expect(await outcome({ load: async wc => {
    wc.emit('will-redirect', event);
    throw Object.assign(new Error('ERR_ABORTED (-3) loading https://example.org/paper'), { code: 'ERR_ABORTED' });
  } })).toEqual({ error: 'redirect' });
  expect(event.preventDefault).toHaveBeenCalled();
});

it('names a page that turned out to be a file', async () => {
  const event = { preventDefault: vi.fn() };
  expect(await outcome({ load: async (_wc, ses) => {
    ses.emit('will-download', event, { getMimeType: () => 'application/pdf', getURL: () => command.url });
    throw Object.assign(new Error('ERR_ABORTED (-3) loading https://example.org/paper'), { code: 'ERR_ABORTED' });
  } })).toEqual({ error: 'not_text' });
  expect(event.preventDefault).toHaveBeenCalled();
});

it('names a page without readable text', async () => {
  expect(await outcome({ text: ' \n\t ' })).toEqual({ error: 'empty' });
});

it('names a site that asks for a human check', async () => {
  expect(await outcome({ text: 'Unfortunately, bots use DuckDuckGo too.', check: true })).toEqual({ error: 'human_check' });
});

it('says nothing about an unknown failure, and does not repeat the words of the browser', async () => {
  expect(await outcome({ load: async () => { throw new Error('ERR_NAME_NOT_RESOLVED PRIVATE'); } })).toBe('closed');
});

it('names a browser that stayed busy', async () => {
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('late', 'TimeoutError')), Math.min(ms, ms > 5000 ? 150 : ms));
    return controller.signal;
  });
  try {
    browser({ load: () => new Promise(() => {}) });
    const driver = createBrowserDriver();
    const bridge = await startBrowserBridge(driver);
    bridges.push(bridge);
    // Места заняты чтениями, которые не кончаются сами; ждущее чтение так и не дождалось.
    const held = [1, 2, 3].map(n => driver.request({ ...command, url: 'https://example.org/' + n }, new AbortController().signal));
    void Promise.allSettled(held);
    const reply = ask(bridge, command);
    expect(await reply).toEqual({ error: 'busy' });
  } finally { vi.restoreAllMocks(); }
});
