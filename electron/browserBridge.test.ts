import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import type { Socket } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { startBrowserBridge } from './browserBridge';
import type { BrowserBridge, BrowserSnapshot } from './browserBridge';

const result = { url: 'https://example.org/', text: 'Успех', pending: false, truncated: false };
const bridges: Array<BrowserBridge> = [];
const connections: Array<Socket> = [];
afterEach(() => {
  bridges.splice(0).forEach(b => b.close());
  connections.splice(0).forEach(c => c.destroy());
});

async function connect(bridge: BrowserBridge) {
  const [port, secret] = bridge.env.SKAZ_BROWSER_BRIDGE!.split(':');
  const socket = createConnection({ host: '127.0.0.1', port: Number(port) });
  connections.push(socket);
  const client = randomBytes(32);
  socket.write(client.subarray(0, 10));
  socket.write(client.subarray(10));
  let buffer: Buffer = Buffer.alloc(0);
  const next = async (size: number): Promise<Buffer> => {
    while (buffer.length < size) {
      const [chunk] = await once(socket, 'data');
      buffer = Buffer.concat([buffer, chunk]);
    }
    const part = buffer.subarray(0, size);
    buffer = buffer.subarray(size);
    return part;
  };
  const server = await next(32);
  const sign = (role: string, data = Buffer.alloc(0)) =>
    createHmac('sha256', Buffer.from(secret!, 'hex')).update(role).update(client).update(server).update(data).digest();
  expect(await next(32)).toEqual(sign('hello'));
  const frame = (payload: unknown) => {
    const body = Buffer.from(JSON.stringify(payload));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length);
    return Buffer.concat([header, sign('request', body), body]);
  };
  return { socket, next, sign, frame };
}

it('delivers one signed UTF-8 request and authenticates the reply, rejecting replays on a new connection', async () => {
  const request = vi.fn(async () => result);
  const bridge = await startBrowserBridge({ request, close: vi.fn() });
  bridges.push(bridge);
  const { socket, next, sign, frame } = await connect(bridge);
  const data = frame({ query: 'Straße' });
  socket.write(data.subarray(0, 31));
  socket.write(data.subarray(31));
  const header = await next(36);
  const reply = await next(header.readUInt32BE());
  expect(header.subarray(4)).toEqual(sign('reply', Buffer.from(reply)));
  expect(JSON.parse(reply.toString())).toEqual(result);
  expect(request).toHaveBeenCalledWith({ query: 'Straße' }, expect.any(AbortSignal));
  const replay = await connect(bridge);
  const closed = once(replay.socket, 'close');
  replay.socket.write(data);
  await closed;
  expect(request).toHaveBeenCalledTimes(1);
});

it('rejects excessive input and does not send internal error details back to the caller', async () => {
  const request = vi.fn(async () => { throw new Error('PRIVATE'); });
  const bridge = await startBrowserBridge({ request, close: vi.fn() });
  bridges.push(bridge);
  for (const data of ['x'.repeat(32 * 1024), 'valid']) {
    const { socket, frame } = await connect(bridge);
    const received = vi.fn();
    socket.on('data', received);
    // Closing with unread input can reach the client as a reset. Either way it gets no data.
    socket.on('error', () => {});
    const closed = new Promise(resolve => { socket.once('close', resolve); });
    socket.write(frame({ data }));
    await closed;
    expect(received).not.toHaveBeenCalled();
  }
  expect(request).toHaveBeenCalledTimes(1);
});

it.each(['shutdown', 'client cancellation'])('aborts pending work on %s', async (scenario) => {
  const aborted = vi.fn();
  const close = vi.fn();
  const request = vi.fn((_data: unknown, signal: AbortSignal) => new Promise<BrowserSnapshot>(resolve => {
    signal.addEventListener('abort', () => { aborted(); resolve(result); });
  }));
  const bridge = await startBrowserBridge({ request, close });
  bridges.push(bridge);
  const { socket, frame } = await connect(bridge);
  socket.write(frame({}));
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  if (scenario === 'shutdown') { bridge.close(); }
  else { socket.destroy(); }
  await vi.waitFor(() => expect(aborted).toHaveBeenCalledOnce());
  bridge.close();
  expect(close).toHaveBeenCalledOnce();
});
