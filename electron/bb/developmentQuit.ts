import type { ChildProcess } from 'node:child_process';

interface ExitEvents {
  on(event: 'SIGINT' | 'SIGTERM' | 'exit', listener: () => void): void;
  off(event: 'SIGINT' | 'SIGTERM' | 'exit', listener: () => void): void;
}

/** A Ctrl+C in the development console does not reliably trigger Electron's
 * before-quit. Use app.quit so recording confirmation and normal drain still run. */
export function developmentQuit(source: ExitEvents, requestQuit: () => void, onExit: () => void) {
  source.on('SIGINT', requestQuit);
  source.on('SIGTERM', requestQuit);
  source.on('exit', onExit);
  return () => {
    source.off('SIGINT', requestQuit);
    source.off('SIGTERM', requestQuit);
    source.off('exit', onExit);
  };
}

// The synchronous exit event cannot await cleanup. Only this instance's
// retained launcher can be signalled. Never rediscover a process by PID or path.
export function signalLauncher(child?: Pick<ChildProcess,'exitCode'|'signalCode'|'killed'|'kill'>) {
  if (!child || child.killed || child.exitCode !== null || child.signalCode !== null) { return; }
  try { child.kill('SIGTERM'); } catch { /* The launcher may have exited in the meantime. */ }
}
