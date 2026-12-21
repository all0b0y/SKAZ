// Preloaded only in the private POSIX dev launcher. Closing a Vite terminal
// can terminate Electron mid-drain, before any JS exit hook runs. A separate
// pipe detects that loss without occupying BB's IPC channel or reading PIDs.
const { Socket } = process.getBuiltinModule('node:net');
const parent = new Socket({fd: 3, readable: true, writable: false});
parent.once('error', () => parent.destroy());
parent.once('close', () => process.kill(process.pid, 'SIGTERM'));
parent.resume();
parent.unref();
