// Main-process only. This is a private, per-backend channel, never renderer IPC, HTTP or CDP.
// Keep the framing in sync with backend/src/skaz/browser_bridge.py.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';

export interface BrowserSnapshot {
  url: string;
  text: string;
  pending: boolean;
  truncated: boolean;
}

export interface BrowserDriver {
  request(payload: unknown, signal: AbortSignal): Promise<BrowserSnapshot>;
  close(): void;
}

/** Only fixed, locally classified outcomes may cross the authenticated channel. */
type RefusalReason = 'redirect' | 'busy' | 'not_text' | 'empty' | 'human_check';

export class BrowserRefusal extends Error {
  readonly #code: RefusalReason;
  constructor(code: RefusalReason, message: string = code) {
    super(message);
    this.#code = code;
  }
  static reason(error: unknown) {
    return error !== null && typeof error === 'object' && #code in error ? error.#code : undefined;
  }
}

export interface BrowserBridge {
  readonly env: Record<string, string>;
  close(): void;
}

const MAX_REQUEST = 32 * 1024;
const MAX_RESPONSE = 128 * 1024;
const HEADER = 36; // uint32 big-endian length + SHA-256 HMAC

function serve(socket: Socket, key: Buffer, driver: BrowserDriver): void {
  const controller = new AbortController();
  let completed = false;
  const deadline = setTimeout(() => socket.destroy(), 35_000);
  deadline.unref();
  // Hard pre-auth deadline so slow-loris drips cannot hold connection slots open before HMAC verification.
  const authDeadline = setTimeout(() => socket.destroy(), 3000);
  authDeadline.unref();
  socket.setTimeout(3000, () => socket.destroy());
  socket.on('error', () => socket.destroy());
  socket.once('close', () => {
    clearTimeout(deadline);
    clearTimeout(authDeadline);
    if (!completed) { controller.abort(); }
  });
  let nonces: Buffer | undefined;
  let buffered: Buffer = Buffer.alloc(0);
  let sent = false;
  const sign = (role: string, body?: Buffer): Buffer => {
    if (!nonces) { throw new Error('Browser handshake required'); }
    const mac = createHmac('sha256', key).update(role).update(nonces);
    if (body) { mac.update(body); }
    return mac.digest();
  };
  const respond = async (payload: unknown): Promise<void> => {
    const value = await driver.request(payload, controller.signal).catch((error: unknown) => {
      const reason = BrowserRefusal.reason(error);
      if (reason) {return {error: reason};}
      throw error;
    });
    if (socket.destroyed || controller.signal.aborted) { return; }
    const body = Buffer.from(JSON.stringify(value));
    if (body.length > MAX_RESPONSE) { socket.destroy(); return; }
    const header = Buffer.alloc(HEADER);
    header.writeUInt32BE(body.length);
    sign('reply', body).copy(header, 4);
    completed = true;
    socket.end(Buffer.concat([header, body]));
  };
  socket.on('data', (chunk: Buffer) => {
    if (sent || buffered.length + chunk.length > (nonces ? HEADER + MAX_REQUEST : 32)) {
      socket.destroy();
      return;
    }
    buffered = Buffer.concat([buffered, chunk]);
    if (!nonces) {
      if (buffered.length < 32) { return; }
      const server = randomBytes(32);
      nonces = Buffer.concat([buffered, server]);
      buffered = Buffer.alloc(0);
      socket.write(Buffer.concat([server, sign('hello')]));
      return;
    }
    if (buffered.length < HEADER) { return; }
    const length = buffered.readUInt32BE(0);
    if (!length || length > MAX_REQUEST || buffered.length > HEADER + length) { socket.destroy(); return; }
    if (buffered.length < HEADER + length) { return; }
    const body = buffered.subarray(HEADER);
    if (!timingSafeEqual(buffered.subarray(4, HEADER), sign('request', body))) { socket.destroy(); return; }
    clearTimeout(authDeadline);
    sent = true;
    socket.setTimeout(0);
    let payload: unknown;
    try { payload = JSON.parse(body.toString('utf8')); }
    catch { socket.destroy(); return; }
    void respond(payload).catch(() => socket.destroy());
  });
}

/** Each connection gets new nonces. The key is never transmitted or sent to a renderer. */
export async function startBrowserBridge(driver: BrowserDriver): Promise<BrowserBridge> {
  const key = randomBytes(32);
  const sockets = new Set<Socket>();
  let closed = false;
  const server = createServer((socket) => {
    if (closed) { socket.destroy(); return; }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    serve(socket, key, driver);
  });
  const close = (): void => {
    if (closed) { return; }
    closed = true;
    server.close();
    for (const socket of sockets) { socket.destroy(); }
    key.fill(0);
    driver.close();
  };
  server.maxConnections = 32;
  server.unref();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        server.on('error', close);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string') { throw new Error('Browser bridge unavailable'); }
    return { env: { SKAZ_BROWSER_BRIDGE: `${address.port}:${key.toString('hex')}` }, close };
  } catch (error) {
    close();
    throw error;
  }
}
