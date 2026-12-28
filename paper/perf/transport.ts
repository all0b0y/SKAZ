import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createBbTransport } from '../../electron/bb/transport';

export const canInspectPeer = (process.platform === 'darwin' && existsSync('/usr/sbin/lsof'))
  || (process.platform === 'linux' && existsSync('/usr/bin/lsof'));

// This isolates the real main-process transport, including lsof, from the chat
// fixture. Only the loopback responder is synthetic. No model or profile needed.
export async function measureTransport(sample: (metric: string, value: number) => void) {
  if (!canInspectPeer) { throw new Error('Transport measurement requires lsof on macOS or Linux'); }
  const groupPid = Number(execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim());
  if (!Number.isSafeInteger(groupPid) || groupPid <= 0) { throw new Error('Invalid process group'); }
  const token = randomUUID();
  const runtime = new AbortController();
  let connections = 0;
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
  });
  server.on('connection', () => { connections++; });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') { throw new Error('Missing test TCP address'); }
    const baseUrl = 'http://127.0.0.1:' + address.port;
    const transport = createBbTransport({
      baseUrl, token, groupPid, hostId: '', version: '', packageRoot: '', dataDir: '', signal: runtime.signal,
    }, runtime.signal);
    const start = performance.now();
    for (let i = 0; i < 50; i++) {
      const t = performance.now();
      const response = await transport.fetch(baseUrl + '/health');
      if (!response.ok || await response.text() !== '{}') { throw new Error('Probe failed'); }
      const elapsed = performance.now() - t;
      sample(i === 0 ? 'transport.open_ms' : 'transport.followup_ms', elapsed);
      sample('transport.get_ms', elapsed);
    }
    sample('transport.total_ms', performance.now() - start);
    sample('transport.connections', connections);
  } finally {
    runtime.abort();
    server.closeAllConnections();
    server.close();
  }
}
