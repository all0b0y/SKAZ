import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';
import { browserRequest, browserTarget, createBrowserDriver } from './browserDriver';
import snapshot from './browserSnapshot.js?raw';

interface ViewOptions { webPreferences: Electron.WebPreferences }
interface ViewStub { webContents: EventEmitter; setBounds: () => void }
type Hook<T, R> = (details: T, reply: (response: R) => void) => void;
type BeforeRequest = Hook<{ method: string; resourceType: string; url: string }, { cancel: boolean }>;
type Outgoing = { requestHeaders: Record<string, string> };
type Incoming = { responseHeaders: Record<string, Array<string>> };

const electron = vi.hoisted(() => ({
  fromPartition: vi.fn(), view: vi.fn<(options: ViewOptions) => ViewStub>(),
}));
vi.mock('electron', () => ({
  session: { fromPartition: electron.fromPartition },
  WebContentsView: class {
    constructor(options: ViewOptions) { return electron.view(options); }
  },
}));

const origin = 'https://docs.python.org';
const url = origin + '/3/search.html?q=asyncio';
const command = { action: 'search', proxyPort: 49_300, url };
const signal = () => new AbortController().signal;

it('accepts only a read or search with an HTTPS destination and a valid local tunnel port', () => {
  for (const [action, proxyPort] of [['read', 1024], ['search', 65_535]]) {
    expect(browserRequest({ action, url, proxyPort })).toEqual({ url: new URL(url), port: proxyPort });
  }
  for (const bad of [
    null, {}, { ...command, action: 'evaluate' }, { ...command, url: 12 },
    { ...command, url: origin + '/' + 'x'.repeat(4096) },
    ...[1023, 65_536, 1040.1, '49300', undefined].map(proxyPort => ({ ...command, proxyPort })),
  ]) {
    expect(() => browserRequest(bad)).toThrow();
  }
});

it('rejects ambiguous or non-web targets even when their origin matches', () => {
  for (const target of [
    'http://docs.python.org/', 'file:///index.html', 'blob:https://docs.python.org/key',
    'data:text/plain,text', 'https://user:pass@docs.python.org', 'https://docs.python.org:444',
    'https://localhost', 'https://a.localhost/', 'https://server.internal/', 'https://name.local/',
    'https://127.0.0.1/', 'https://[::1]/', 'https://192.0.2.1/',
  ]) {
    expect(browserTarget(target, new URL(target).origin), target).toBe(false);
    expect(() => browserRequest({ ...command, url: target })).toThrow();
  }
  expect(browserTarget('invalid', origin)).toBe(false);
  expect(browserTarget('https://sub.docs.python.org/', origin)).toBe(false);
  expect(browserTarget('https://docs.python.org.example.org/', origin)).toBe(false);
  expect(browserTarget('https://DOCS.PYTHON.ORG:443/3/library/#section', origin)).toBe(true);
});

beforeEach(() => vi.clearAllMocks());

function fixture() {
  const webRequest = {
    onBeforeRequest: vi.fn<(handler: BeforeRequest) => void>(),
    onBeforeSendHeaders: vi.fn<(handler: Hook<Outgoing, Outgoing>) => void>(),
    onHeadersReceived: vi.fn<(handler: Hook<Incoming, Incoming>) => void>(),
  };
  const ses = Object.assign(new EventEmitter(), {
    webRequest, setProxy: vi.fn(),
    setPermissionRequestHandler: vi.fn<(handler: (page: EventEmitter, name: string, reply: (allow: boolean) => void) => void) => void>(),
    setPermissionCheckHandler: vi.fn<(handler: () => boolean) => void>(),
    setDevicePermissionHandler: vi.fn<(handler: () => boolean) => void>(), setSpellCheckerEnabled: vi.fn(), closeAllConnections: vi.fn(),
    clearAuthCache: vi.fn(), clearData: vi.fn(),
  });
  const wc = Object.assign(new EventEmitter(), {
    loadURL: vi.fn(), isDestroyed: vi.fn(() => false), close: vi.fn(), getURL: vi.fn(() => url),
    setWebRTCIPHandlingPolicy: vi.fn(), setWindowOpenHandler: vi.fn<(handler: () => Electron.WindowOpenHandlerResponse) => void>(),
    executeJavaScriptInIsolatedWorld: vi.fn().mockResolvedValue({ url, text: 'ok', pending: false, truncated: false }),
  });
  electron.fromPartition.mockReturnValue(ses);
  electron.view.mockReturnValue({ webContents: wc, setBounds: vi.fn() });
  return { driver: createBrowserDriver(), wc, ses, webRequest };
}

it('isolates the hidden page, disables capabilities and runs only the bundled snapshot', async () => {
  const { driver, wc, ses } = fixture();
  await driver.request({ ...command, script: 'untrusted text' }, signal());
  expect(electron.fromPartition).toHaveBeenCalledWith(expect.stringMatching(/^skaz-agent-/), { cache: false });
  expect(ses.setProxy).toHaveBeenCalledWith({
    mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:49300', proxyBypassRules: '<-loopback>',
  });
  const prefs = electron.view.mock.calls[0]![0].webPreferences;
  expect(prefs.session).toBe(ses);
  expect(prefs).toMatchObject({
    nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true,
    disableDialogs: true, webviewTag: false,
  });
  expect(prefs.preload).toBeUndefined();
  const respond = vi.fn();
  ses.setPermissionRequestHandler.mock.calls[0]![0](wc, 'geolocation', respond);
  expect(respond).toHaveBeenCalledWith(false);
  expect(ses.setPermissionCheckHandler.mock.calls[0]![0]()).toBe(false);
  expect(ses.setDevicePermissionHandler.mock.calls[0]![0]()).toBe(false);
  expect(wc.setWindowOpenHandler.mock.calls[0]![0]()).toEqual({ action: 'deny' });
  const preventDefault = vi.fn();
  ses.emit('will-download', { preventDefault });
  wc.emit('will-attach-webview', { preventDefault });
  expect(preventDefault).toHaveBeenCalledTimes(2);
  const choose = vi.fn();
  wc.emit('select-client-certificate', { preventDefault }, url, [], choose);
  expect(preventDefault).toHaveBeenCalledTimes(3);
  expect(choose).toHaveBeenCalledExactlyOnceWith();
  expect(wc.loadURL).toHaveBeenCalledWith(url);
  expect(wc.executeJavaScriptInIsolatedWorld).toHaveBeenCalledWith(732, [{ code: snapshot }]);
  expect(wc.close).toHaveBeenCalledWith({ waitForBeforeUnload: false });
  expect(ses.closeAllConnections).toHaveBeenCalledOnce();
  expect(ses.clearAuthCache).toHaveBeenCalledOnce();
  expect(ses.clearData).toHaveBeenCalledOnce();
  driver.close();
});

it('filters live requests and response headers and revokes access before reusing a session', async () => {
  const { driver, webRequest, wc } = fixture();
  const cancelled = (method: string, resourceType: string, target = url) => {
    const reply = vi.fn<(response: { cancel: boolean }) => void>();
    webRequest.onBeforeRequest.mock.calls[0]![0]({ method, resourceType, url: target }, reply);
    return reply.mock.calls[0]![0].cancel;
  };
  wc.loadURL.mockImplementation(() => {
    const external = 'https://example.org/';
    expect(cancelled('GET', 'mainFrame')).toBe(false);
    expect(cancelled('GET', 'script')).toBe(false);
    expect(cancelled('POST', 'xhr')).toBe(true);
    expect(cancelled('GET', 'subFrame')).toBe(true);
    expect(cancelled('GET', 'xhr', external)).toBe(true);
    const preventDefault = vi.fn();
    wc.emit('will-redirect', { url: external, preventDefault });
    wc.emit('will-navigate', { url: external, preventDefault });
    wc.emit('will-navigate', { url: origin + '/submit', preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(3);
    wc.emit('will-redirect', { url: origin + '/3/', preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(3);
    const reply = vi.fn();
    webRequest.onBeforeSendHeaders.mock.calls[0]![0]({ requestHeaders: {
      Cookie: 'a', AUTHORIZATION: 'b', 'Proxy-Authorization': 'c', referer: url, Accept: '*/*',
    } }, reply);
    expect(reply).toHaveBeenCalledWith({ requestHeaders: { Accept: '*/*' } });
    webRequest.onHeadersReceived.mock.calls[0]![0]({ responseHeaders: {
      'Set-Cookie': ['a'], 'set-cookie2': ['b'], 'ALT-SVC': ['c'], 'Clear-Site-Data': ['*'], ETag: ['id'],
    } }, reply);
    expect(reply).toHaveBeenLastCalledWith({ responseHeaders: { ETag: ['id'] } });
  });
  await driver.request(command, signal());
  expect(cancelled('GET', 'mainFrame')).toBe(true);
  driver.close();
});

it('rejects a changed origin before or during extraction and cleans up on failure', async () => {
  const { driver, wc, ses } = fixture();
  const external = 'https://example.org/';
  wc.getURL.mockReturnValueOnce(external);
  await expect(driver.request(command, signal())).rejects.toThrow('Blocked redirect');
  expect(wc.executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled();
  wc.executeJavaScriptInIsolatedWorld.mockResolvedValueOnce({ url: external, text: 'other origin', pending: false, truncated: false });
  await expect(driver.request(command, signal())).rejects.toThrow('Blocked page');
  expect(ses.clearData).toHaveBeenCalledTimes(2);
  driver.close();
});

it('bounds the response by encoded bytes for multilingual pages', async () => {
  const { driver, wc } = fixture();
  wc.executeJavaScriptInIsolatedWorld.mockResolvedValue({ url, text: '語'.repeat(72_000), pending: false, truncated: false });
  const result = await driver.request(command, signal());
  expect(result).toMatchObject({ truncated: true, text: expect.stringMatching(/^語+$/) });
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(120 * 1024);
  driver.close();
});
