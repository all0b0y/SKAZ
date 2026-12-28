// Браузер агента: очередь чтений, размер ответа, какой текст страницы берётся.
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createBrowserDriver } from '../../../electron/browserDriver';
import snapshot from '../../../electron/browserSnapshot.js?raw';
import { fake, pageOf } from './fakes';

const electron = vi.hoisted(() => ({ fromPartition: vi.fn(), view: vi.fn<(options: unknown) => object>() }));
vi.mock('electron', () => ({
  session: { fromPartition: electron.fromPartition },
  WebContentsView: class { constructor(o: unknown) { return electron.view(o); } },
}));

const command = (path: string) => ({ action: 'read', proxyPort: 49_300, url: 'https://example.org/' + path });
const never = () => new AbortController().signal;
let loads: Array<{ url: string; done: () => void; fail: (error: Error) => void }>;
let text = 'ok';
beforeEach(() => {
  loads = []; text = 'ok';
  const hook = vi.fn();
  electron.fromPartition.mockImplementation(() => Object.assign(new EventEmitter(), {
    webRequest: { onBeforeRequest: hook, onBeforeSendHeaders: hook, onHeadersReceived: hook },
    setProxy: vi.fn(), setPermissionRequestHandler: hook, setPermissionCheckHandler: hook, setDevicePermissionHandler: hook,
    setSpellCheckerEnabled: hook, closeAllConnections: vi.fn(), clearAuthCache: vi.fn(), clearData: vi.fn(),
  }));
  electron.view.mockImplementation(() => {
    let current = '';
    let closed = false;
    let stop: (() => void) | undefined;
    return { setBounds: vi.fn(), webContents: Object.assign(new EventEmitter(), {
      loadURL: (url: string) => new Promise<void>((resolve, reject) => {
        current = url; stop = () => reject(new Error('ERR_ABORTED'));
        loads.push({ url, done: resolve, fail: reject });
      }),
      isDestroyed: () => closed, close: () => { closed = true; stop?.(); }, getURL: () => current,
      setWebRTCIPHandlingPolicy: vi.fn(), setWindowOpenHandler: vi.fn(),
      executeJavaScriptInIsolatedWorld: async () => ({ url: current, text, pending: false, truncated: false }),
    }) };
  });
});
afterEach(() => { vi.useRealTimers(); });
const turn = () => new Promise(resolve => { setTimeout(resolve, 5); });
const started = () => loads.map(load => load.url.split('/').at(-1));

it('waits for a free place in the order of asking and never opens more than three pages', async () => {
  const driver = createBrowserDriver();
  const reads = ['a', 'b', 'c', 'd', 'e'].map(path => driver.request(command(path), never()));
  await vi.waitFor(() => expect(loads).toHaveLength(3));
  await turn();
  expect(started()).toEqual(['a', 'b', 'c']);
  loads[1]!.done();
  await vi.waitFor(() => expect(started()).toEqual(['a', 'b', 'c', 'd']));
  loads[0]!.done();
  await vi.waitFor(() => expect(started()).toEqual(['a', 'b', 'c', 'd', 'e']));
  loads.forEach(load => load.done());
  expect((await Promise.all(reads)).map(row => row.url.split('/').at(-1))).toEqual(['a', 'b', 'c', 'd', 'e']);
});

it('gives the place of a cancelled wait to the next one', async () => {
  const driver = createBrowserDriver();
  const busy = ['a', 'b', 'c'].map(path => driver.request(command(path), never()));
  await vi.waitFor(() => expect(loads).toHaveLength(3));
  const leaving = new AbortController();
  const cancelled = driver.request(command('gone'), leaving.signal);
  const next = driver.request(command('next'), never());
  const outcome = Promise.allSettled([cancelled]);
  leaving.abort();
  expect((await outcome)[0].status).toBe('rejected');
  loads[2]!.done();
  await vi.waitFor(() => expect(started()).toEqual(['a', 'b', 'c', 'next']));
  loads.forEach(load => load.done());
  await expect(next).resolves.toMatchObject({ text: 'ok' });
  await Promise.all(busy);
});

it('ends the waiting reads when the browser closes', async () => {
  const driver = createBrowserDriver();
  const reads = ['a', 'b', 'c', 'd'].map(path => driver.request(command(path), never()));
  const outcome = Promise.allSettled(reads);
  await vi.waitFor(() => expect(loads).toHaveLength(3));
  driver.close();
  expect((await outcome).map(row => row.status)).toEqual(['rejected', 'rejected', 'rejected', 'rejected']);
  expect(loads).toHaveLength(3);
});

it('counts the 28 seconds from the moment of asking, waiting included', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const abort = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('late', 'TimeoutError')), ms);
    return controller.signal;
  });
  try {
    const driver = createBrowserDriver();
    const first = ['a', 'b', 'c'].map(path => driver.request(command(path), never()));
    await vi.advanceTimersByTimeAsync(1000);
    const settled = vi.fn();
    void driver.request(command('late'), never()).then(settled, settled);
    void Promise.allSettled(first);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(settled).not.toHaveBeenCalled();
    loads[0]!.done();
    await vi.advanceTimersByTimeAsync(100);
    expect(started()).toContain('late');
    await vi.advanceTimersByTimeAsync(8500);
    expect(settled).toHaveBeenCalledOnce();
    expect(settled.mock.calls[0]![0]).toBeInstanceOf(Error);
  } finally { abort.mockRestore(); }
});

it.each([['Cyrillic', 'я', 55_000], ['Latin', 'a', 65_000], ['Chinese', '汉', 38_000], ['emoji', '🙂', 55_000]])(
  'keeps as much of a %s page as fits', async (_name, letter, least) => {
    text = letter.repeat(65_000 / letter.length);
    const driver = createBrowserDriver();
    const read = driver.request(command('long'), never());
    await vi.waitFor(() => expect(loads).toHaveLength(1));
    loads[0]!.done();
    const page = await read;
    const bytes = Buffer.byteLength(JSON.stringify(page));
    expect(bytes).toBeLessThanOrEqual(120 * 1024);
    expect(page.text.length).toBeGreaterThanOrEqual(least);
    expect(page.truncated).toBe(page.text.length < text.length);
    expect(text.startsWith(page.text)).toBe(true);
    expect(page.text).toBe(Buffer.from(page.text).toString());
  });

const read = (html: string) =>
  fake<{ text: string }>(runInNewContext(snapshot, { document: pageOf(html), location: new URL('https://example.org/a'), URL })).text;

it('takes the only article without the rest of the page, and main before any article', () => {
  const single = read('<div>Subscribe to the newsletter</div><article>The whole story</article>');
  expect(single).toContain('The whole story');
  expect(single).not.toContain('newsletter');
  const inMain = read('<article>Teaser</article><main><article>One</article><article>Two</article></main>');
  expect(inMain).toContain('One');
  expect(inMain).toContain('Two');
  expect(inMain).not.toContain('Teaser');
});

it('does not take an empty article or main for the page', () => {
  expect(read('<article></article><div>The real text of the page</div>')).toContain('The real text of the page');
  expect(read('<main> <script>1</script></main><article>The story is here</article><div>Menu</div>')).toContain('The story is here');
  expect(read('<main></main><article> </article><p>Only a paragraph</p>')).toContain('Only a paragraph');
});

it('reads a thread whose posts are articles in one body of the page', () => {
  const thread = read('<div class="body"><article>Question</article><article>Reply</article></div><article>Footer promo</article>');
  expect(thread).toContain('Question');
  expect(thread).toContain('Reply');
});
