// @vitest-environment node
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { QuitController } from '../quitController';
import { developmentQuit, signalLauncher } from './developmentQuit';

it('CH-27 handles repeated terminal shutdown through normal save and shutdown exactly once', async () => {
  const source = new EventEmitter();
  const order: Array<string> = [];
  const quit = new QuitController({
    hasUnsentAudio: () => false, confirmDiscard: () => false,
    saveBeforeQuit: async () => {order.push('save'); return true;},
    stopBackend: async () => {order.push('stop');},
    quit: () => {order.push('quit');},
  });
  const emergency = vi.fn();
  const dispose = developmentQuit(source, () => quit.onBeforeQuit(), emergency);
  source.emit('SIGINT');
  source.emit('SIGTERM');
  await quit.settled();
  expect(order).toEqual(['save','stop','quit']);
  expect(emergency).not.toHaveBeenCalled();
  source.emit('exit');
  expect(emergency).toHaveBeenCalledTimes(1);
  dispose();
  expect(source.listenerCount('SIGINT')).toBe(0);
  expect(source.listenerCount('SIGTERM')).toBe(0);
  expect(source.listenerCount('exit')).toBe(0);
});

it('CH-27 exit fallback only signals the live launcher object and tolerates a race with exit', () => {
  const kill = vi.fn().mockReturnValue(true);
  const live = {exitCode:null, signalCode:null, killed:false, kill};
  signalLauncher(undefined);
  signalLauncher({...live, exitCode:0});
  signalLauncher({...live, killed:true});
  signalLauncher({...live, signalCode:'SIGTERM'});
  expect(kill).not.toHaveBeenCalled();
  signalLauncher(live);
  expect(kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
  kill.mockImplementation(() => {throw new Error('already exited');});
  expect(() => signalLauncher(live)).not.toThrow();
});

it.skipIf(process.platform === 'win32')('CH-27 the dev launcher notices parent loss and can also finish first', async () => {
  const guard = resolve('electron/bb/developmentParent.cjs');
  for (const parentFirst of [true, false]) {
    const script = [
      'const keep = ' + (parentFirst ? 'setInterval(() => {}, 1000)' : 'null'),
      'process.once("SIGTERM", () => { clearInterval(keep); process.stdout.write("stopped"); })',
      'process.stdout.write("ready")',
    ].join(';');
    const child = spawn(process.execPath, ['--require', guard, '-e', script], {
      stdio: ['ignore', 'pipe', 'ignore', 'pipe'],
    });
    const code = once(child, 'close');
    let output = '';
    child.stdout?.on('data', (data: Buffer) => {
      output += data.toString();
      if (output === 'ready' && parentFirst) { child.stdio[3]?.destroy(); }
    });
    let expired = false;
    const timer = setTimeout(() => { expired = true; child.kill('SIGTERM'); }, 2500);
    try {
      expect(await code).toEqual([0, null]);
      expect(expired).toBe(false);
      expect(output).toBe(parentFirst ? 'readystopped' : 'ready');
    } finally { clearTimeout(timer); }
  }
});
