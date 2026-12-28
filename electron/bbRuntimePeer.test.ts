// @vitest-environment node
import { Socket } from 'node:net';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { assertBbPeer } from './bbRuntime';

const { execute } = vi.hoisted(() => ({ execute: vi.fn<(binary: string, args: Array<string>, options: unknown) => Promise<{ stdout: string }>>() }));
vi.mock('node:util', async (original) => ({ ...await original<object>(), promisify: () => execute }));

const peerPort = 55_555;
const clientPort = 55_556;
const pid = '10002';
const group = 10_001;
const client = `p12345\ng${group}\nf7\nn127.0.0.1:${clientPort}->127.0.0.1:${peerPort}\n`;
const matchingPeer = `p${pid}\ng${group}\nf19\nn127.0.0.1:${peerPort}->127.0.0.1:${clientPort}\n`;

function connectedSocket() {
  const socket = new Socket();
  Object.defineProperty(socket, 'localPort', { value: clientPort });
  return socket;
}

describe('BB peer ownership', () => {
  beforeEach(() => { execute.mockReset(); });

  it('waits for the exact accepted server descriptor after the TCP handshake', async () => {
    execute.mockRejectedValueOnce(Object.assign(new Error('No matching files'), { code: 1 }))
      .mockResolvedValueOnce({ stdout: client })
      .mockResolvedValueOnce({ stdout: client + matchingPeer });
    await expect(assertBbPeer(connectedSocket(), peerPort, group, new AbortController().signal)).resolves.toBeUndefined();
    const binary = process.platform === 'linux' ? '/usr/bin/lsof' : '/usr/sbin/lsof';
    const args = ['-nP', '-a', '-g', String(group), `-iTCP:${peerPort}`, '-sTCP:ESTABLISHED', '-Fpgn'];
    expect(execute.mock.calls.map(([file, options]) => [file, options])).toEqual([
      [binary, args], [binary, args], [binary, args],
    ]);
  });

  it('rejects an exact peer outside of the launcher group without retrying', async () => {
    execute.mockResolvedValueOnce({ stdout: matchingPeer.replace(`g${group}`, 'g99999') });
    await expect(assertBbPeer(connectedSocket(), peerPort, group, new AbortController().signal)).rejects.toThrow('different process group');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('keeps an aborted socket unauthenticated', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(assertBbPeer(connectedSocket(), peerPort, group, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(execute).not.toHaveBeenCalled();
  });
});
