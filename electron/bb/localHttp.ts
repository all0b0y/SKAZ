import { Agent, request } from 'node:http';
import type { IncomingMessage, RequestOptions } from 'node:http';

const CAPACITY = 4;

export function localAgent(lifetime: AbortSignal): Agent {
  const agent = new Agent({
    keepAlive: true, maxSockets: CAPACITY, maxFreeSockets: CAPACITY, maxTotalSockets: CAPACITY,
    timeout: 30_000,
  });
  lifetime.addEventListener('abort', () => agent.destroy(), { once: true });
  return agent;
}

// Node counts sockets after an asynchronous createConnection callback. Reserve a
// slot before starting peer inspection too, even on a burst into an empty pool.
export function boundedRequests() {
  let available = CAPACITY;
  const queue = new Set<() => void>();
  return async <T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> => {
    signal.throwIfAborted();
    if (available) { available--; }
    else {
      await new Promise<void>((resolve, reject) => {
        const cancel = () => { queue.delete(proceed); reject(signal.reason); };
        const proceed = () => {
          signal.removeEventListener('abort', cancel);
          queue.delete(proceed);
          resolve();
        };
        queue.add(proceed);
        signal.addEventListener('abort', cancel, { once: true });
      });
    }
    try {
      signal.throwIfAborted();
      return await work();
    } finally {
      const next = queue.values().next().value;
      if (next) { next(); }
      else { available++; }
    }
  };
}

// An idle peer may close between checkout and the first write. Only reissue a
// GET, once, before response headers, and never after a failed ownership check.
export function requestLocal(options: RequestOptions, body: string | Buffer | undefined,
                             receive: (response: IncomingMessage) => void, reject: (error: Error) => void) {
  function attempt(retry: boolean) {
    let received = false;
    const req = request(options, (response) => {
      received = true;
      receive(response);
    });
    req.once('error', (error: NodeJS.ErrnoException) => {
      if (retry && !received && req.socket && !options.signal?.aborted
          && (error.code === 'ECONNRESET' || error.code === 'EPIPE')) {
        attempt(false);
      } else { reject(error); }
    });
    req.end(body);
  }
  attempt(options.method === 'GET');
}
